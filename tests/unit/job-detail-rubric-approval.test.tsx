// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { Job, RubricApprovalStatus } from '@/types'

const api = vi.hoisted(() => ({
  getJob: vi.fn(),
  getApplications: vi.fn(),
  getPrompts: vi.fn(),
  getPromptGenerationInstructions: vi.fn(),
  getReasoningModels: vi.fn(),
  generatePrompt: vi.fn(),
  updateJob: vi.fn(),
  previewLegacyRubricConversion: vi.fn(),
}))

vi.mock('@/lib/api', () => ({ api, TalentMatchApiError: class TalentMatchApiError extends Error {} }))
vi.mock('@/components/ApplicationsTable', () => ({ ApplicationsTable: () => null }))
vi.mock('@/components/PipelineVisualizer', () => ({ PipelineVisualizer: () => null }))
vi.mock('@/components/DeleteJobDialog', () => ({ DeleteJobDialog: () => null }))
vi.mock('@/components/UploadRubricDialog', () => ({ UploadRubricDialog: () => null }))

import { JobDetailView } from '@/components/JobDetailView'
import { CreateJobDialog } from '@/components/CreateJobDialog'
import { TooltipProvider } from '@/components/ui/tooltip'

function job(hasApprovedRubric: boolean | undefined, status: RubricApprovalStatus): Job & { hasApprovedRubric?: boolean } {
  return {
    jobId: 'job-1', jobCode: 'JOB-1', title: 'Engineer', department: 'Engineering',
    organization: 'Example', postingDate: '2026-01-01', createdBy: 'admin',
    createdAt: '2026-01-01', status: 'Active', hasApprovedRubric,
    currentVersion: {
      versionId: 'current', jobId: 'job-1',
      rubric: [{ id: 'cat', name: 'Technical', description: 'Current category', weight: 1 }],
      mustHaves: [], desiredCriteria: [], runsPerApplication: 3, aggregationStrategy: 'median',
      longlistThreshold: 60, shortlistThreshold: 75, varianceThreshold: 15,
      rubricApprovalStatus: status, rubricSource: 'manual', createdAt: '2026-01-01',
    },
    stats: {
      totalApplications: 0, queued: 0, extracting: 0, scoring: 0, completed: 0,
      failed: 0, needsManualReview: 0, longlistCount: 0, shortlistCount: 0, excludedCount: 0,
    },
  }
}

function itemizedJob(): Job {
  const result = job(true, 'approved')
  result.currentVersion.rubricEnvelope = {
    schemaVersion: 'rubric-v2',
    categories: [{ id: 'cat', name: 'Technical', weight: 1, description: 'Original SQL', order: 0 }],
    items: [{
      id: 'item', categoryId: 'cat', text: 'Original SQL', requirementType: 'must_have',
      order: 0, sourceText: 'Original SQL', reviewStatus: 'confirmed', createdFrom: 'extracted',
    }],
  }
  return result
}

async function openPromptManagement() {
  render(
    <TooltipProvider>
      <JobDetailView jobId="job-1" onBack={vi.fn()} onApplicationClick={vi.fn()}
        onUploadApplications={vi.fn()} onEditJob={vi.fn()} />
    </TooltipProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Prompt Management' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getApplications.mockResolvedValue([])
  api.getPrompts.mockResolvedValue([])
  api.getPromptGenerationInstructions.mockResolvedValue([])
  api.getReasoningModels.mockResolvedValue({
    defaultModel: 'test-model', defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['high'],
    models: [{ slot: 'default', deployment: 'test-model', isDefault: true }],
  })
  api.generatePrompt.mockResolvedValue({ promptText: 'Generated prompt', generationMetadata: {} })
  api.updateJob.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('job editing with an itemized rubric', () => {
  it('preserves edited items when the category name is changed and the job is saved', async () => {
    render(<CreateJobDialog open editingJob={itemizedJob()} onClose={vi.fn()} />)
    await screen.findByText('Itemized Rubric')
    const edit = document.querySelector<HTMLElement>('[data-edit-item="item"]')
    expect(edit).not.toBeNull()
    fireEvent.click(edit!)
    const item = document.querySelector<HTMLElement>('[data-item-id="item"]')
    expect(item).not.toBeNull()
    fireEvent.change(within(item!).getByRole('textbox'), { target: { value: 'Expert PostgreSQL' } })
    fireEvent.click(within(item!).getByRole('button', { name: 'Save' }))
    fireEvent.change(screen.getByDisplayValue('Technical'), { target: { value: 'Platform' } })

    expect(screen.queryByText('Must-Have Requirements')).toBeNull()
    expect(screen.queryByText('Desired Criteria')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Update Job' }))
    await waitFor(() => expect(api.updateJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
      rubric: expect.objectContaining({
        schemaVersion: 'rubric-v2',
        categories: [expect.objectContaining({ id: 'cat', name: 'Platform' })],
        items: [expect.objectContaining({ id: 'item', text: 'Expert PostgreSQL', sourceText: 'Original SQL' })],
      }),
      mustHaves: [expect.objectContaining({ criterion: 'Expert PostgreSQL', description: 'Expert PostgreSQL' })],
    })))
  })

  it('adds a category without discarding the itemized rubric', async () => {
    render(<CreateJobDialog open editingJob={itemizedJob()} onClose={vi.fn()} />)
    await screen.findByText('Itemized Rubric')
    fireEvent.click(screen.getByRole('button', { name: 'Add Category' }))
    const names = screen.getAllByPlaceholderText('e.g., Technical Skills')
    fireEvent.change(names[1], { target: { value: 'Collaboration' } })
    const weights = screen.getAllByPlaceholderText('0.30')
    fireEvent.change(weights[0], { target: { value: '0.6' } })
    fireEvent.change(weights[1], { target: { value: '0.4' } })
    fireEvent.change(screen.getAllByPlaceholderText('Add item text')[1], { target: { value: 'Support team delivery' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add item' })[1])
    fireEvent.click(screen.getByRole('button', { name: 'Update Job' }))

    await waitFor(() => expect(api.updateJob).toHaveBeenCalledOnce())
    const submitted = api.updateJob.mock.calls[0][1]
    expect(submitted.rubric.categories).toEqual([
      expect.objectContaining({ id: 'cat', name: 'Technical', weight: 0.6 }),
      expect.objectContaining({ name: 'Collaboration', weight: 0.4 }),
    ])
    expect(submitted.rubric.items).toEqual([
      expect.objectContaining({ id: 'item', text: 'Original SQL' }),
      expect.objectContaining({ text: 'Support team delivery', categoryId: submitted.rubric.categories[1].id }),
    ])
  })

  it('prevents deleting a category until its items have been moved or removed', async () => {
    const editingJob = itemizedJob()
    const envelope = editingJob.currentVersion.rubricEnvelope!
    envelope.categories[0].weight = 0.6
    envelope.categories.push({ id: 'other', name: 'Delivery', weight: 0.4, order: 1 })
    envelope.items.push({
      id: 'other-item', categoryId: 'other', text: 'Deliver reliably', requirementType: 'desired',
      order: 0, reviewStatus: 'confirmed', createdFrom: 'manual',
    })
    const error = vi.spyOn(toast, 'error')
    render(<CreateJobDialog open editingJob={editingJob} onClose={vi.fn()} />)
    await screen.findByText('Itemized Rubric')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Technical' }))
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/move or remove/i))
    expect(document.querySelector('[data-item-id="item"]')).not.toBeNull()

    const item = document.querySelector<HTMLElement>('[data-item-id="item"]')
    const remove = item?.parentElement?.querySelector<HTMLElement>('[data-action="remove-item"]')
    expect(remove).not.toBeNull()
    fireEvent.click(remove!)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Technical' }))
    expect(document.querySelector('[data-category-id="cat"]')).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('0.30'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update Job' }))

    await waitFor(() => expect(api.updateJob).toHaveBeenCalledOnce())
    expect(api.updateJob.mock.calls[0][1].rubric).toMatchObject({
      categories: [{ id: 'other', name: 'Delivery' }],
      items: [{ id: 'other-item', text: 'Deliver reliably' }],
    })
  })

  it('keeps unsaved legacy edits when a conversion preview is cancelled', async () => {
    const editingJob = job(undefined, 'approved')
    api.previewLegacyRubricConversion.mockResolvedValue(itemizedJob().currentVersion.rubricEnvelope)
    render(<CreateJobDialog open editingJob={editingJob} onClose={vi.fn()} />)
    fireEvent.change(await screen.findByDisplayValue('Technical'), { target: { value: 'Unsaved legacy name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview legacy conversion' }))
    await screen.findByText('Itemized Rubric')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel preview' }))

    expect(screen.getByDisplayValue('Unsaved legacy name')).toBeTruthy()
    expect(screen.getByText('Must-Have Requirements')).toBeTruthy()
    expect(screen.getByText('Desired Criteria')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update Job' }))
    await waitFor(() => expect(api.updateJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
      rubric: [expect.objectContaining({ id: 'cat', name: 'Unsaved legacy name', description: 'Current category' })],
    })))
  })
})

describe('job detail prompt management approval', () => {
  it('allows generation from an older approved rubric while the current version is a draft', async () => {
    api.getJob.mockResolvedValue(job(true, 'draft'))
    await openPromptManagement()

    fireEvent.click(await screen.findByRole('button', { name: 'Generate from Rubric' }))
    await waitFor(() => expect(api.generatePrompt).toHaveBeenCalledWith('job-1'))
  })

  it.each<RubricApprovalStatus>(['draft', 'approved'])(
    'keeps prompt management blocked when the server reports no usable approved rubric (%s current)',
    async status => {
      api.getJob.mockResolvedValue(job(false, status))
      await openPromptManagement()

      expect(await screen.findByText('Job must have an approved rubric before managing prompts')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Generate from Rubric' })).toBeNull()
    },
  )

  it('preserves the current-version gate for APIs that do not return approval availability', async () => {
    api.getJob.mockResolvedValue(job(undefined, 'approved'))
    await openPromptManagement()

    expect(await screen.findByRole('button', { name: 'Generate from Rubric' })).toBeTruthy()
  })
})
