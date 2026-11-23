// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrganizationAdmin } from '@/components/OrganizationAdmin'
import { CreateJobDialog } from '@/components/CreateJobDialog'
import { api, organizationAdminApi, TalentMatchApiError } from '@/lib/api'
import type { Job } from '@/types'

// Icon glyphs are not part of this behavioral test; avoid transforming the entire icon catalog.
vi.mock('@phosphor-icons/react', () => ({
  Buildings: () => null, ShieldCheck: () => null, Warning: () => null,
  ArrowsOutCardinal: () => null, X: () => null, Plus: () => null,
  UploadSimple: () => null, File: () => null, Sparkle: () => null, WarningCircle: () => null,
}))
vi.mock('@/components/RubricEditor', () => ({ RubricEditor: () => null }))

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: { ...actual.api, getJobScopeOrganizations: vi.fn(async () => [organization]), updateJob: vi.fn(async () => ({})) },
    organizationAdminApi: {
      listOrganizations: vi.fn(),
      createOrganization: vi.fn(),
      createDepartment: vi.fn(),
      updateDepartment: vi.fn(),
      registerMembership: vi.fn(),
      grantRole: vi.fn(),
      revokeRole: vi.fn(),
    },
  }
})

const organizationId = '40000000-0000-4000-8000-000000000001'
const departmentId = '50000000-0000-4000-8000-000000000001'
const objectId = '60000000-0000-4000-8000-000000000001'
const organization = {
  id: organizationId,
  name: 'Contoso',
  status: 'active' as const,
  departments: [{ id: departmentId, organizationId, name: 'Engineering', status: 'active' as const }],
}

function activateTab(name: RegExp) {
  fireEvent.focus(screen.getByRole('tab', { name }))
}

describe('Organization Admin dialog', () => {
  afterEach(cleanup)

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(organizationAdminApi.listOrganizations).mockResolvedValue([organization])
    vi.mocked(organizationAdminApi.registerMembership).mockResolvedValue({
      userObjectId: objectId,
      organizationId,
      departmentIds: [departmentId],
      defaultDepartmentId: departmentId,
    })
    vi.mocked(organizationAdminApi.revokeRole).mockResolvedValue()
  })

  it('loads authorized organizations into a named selector', async () => {
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin />)

    expect(await screen.findByRole('option', { name: 'Contoso' })).toBeTruthy()
    expect((screen.getByLabelText(/^organization$/i) as HTMLSelectElement).value).toBe(organizationId)
    expect(organizationAdminApi.listOrganizations).toHaveBeenCalledOnce()
  })

  it('uses named authorized scopes in the Entra job dialog rather than free-text scope names', async () => {
    render(<CreateJobDialog open onClose={vi.fn()} {...{ authMode: 'entra' as const }} />)
    expect(await screen.findByRole('option', { name: 'Contoso' })).toBeTruthy()
    expect(await screen.findByRole('option', { name: 'Engineering' })).toBeTruthy()
  })

  it('sends the selected normalized job pair through the existing typed update transport', async () => {
    const editingJob = {
      jobId: 'job', jobCode: 'CODE', title: 'Role', department: 'Engineering', organization: 'Contoso',
      organizationId, departmentId, postingDate: '2026-11-01T00:00:00Z',
      currentVersion: { versionId: 'version', rubric: [{ id: 'rubric', name: 'Experience', description: 'Experience', weight: 1 }],
        mustHaves: [], runsPerApplication: 3, aggregationStrategy: 'median', longlistThreshold: 60, shortlistThreshold: 75 },
    } as Job
    render(<CreateJobDialog open authMode="entra" editingJob={editingJob} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'Contoso' })
    fireEvent.click(screen.getByRole('button', { name: 'Update Job' }))
    await waitFor(() => expect(api.updateJob).toHaveBeenCalledWith('job', expect.objectContaining({
      organizationId, departmentId, organization: 'Contoso', department: 'Engineering',
    })))
  })

  it('keeps catalog failures visible rather than presenting an empty successful selection', async () => {
    vi.mocked(organizationAdminApi.listOrganizations).mockRejectedValue(
      new TalentMatchApiError('Scope catalog unavailable.', 503, 'directory_unavailable', 'catalog-correlation'),
    )
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin={false} />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/catalog-correlation/)
    expect(organizationAdminApi.registerMembership).not.toHaveBeenCalled()
  })

  it('creates an organization by name and selects it', async () => {
    const newOrganization = {
      id: '40000000-0000-4000-8000-000000000002',
      name: 'Fabrikam',
      status: 'active' as const,
      departments: [{
        id: '50000000-0000-4000-8000-000000000002',
        organizationId: '40000000-0000-4000-8000-000000000002',
        name: 'People',
        status: 'active' as const,
      }],
    }
    vi.mocked(organizationAdminApi.createOrganization).mockResolvedValue(newOrganization)
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin />)
    await screen.findByRole('option', { name: 'Contoso' })

    fireEvent.change(screen.getByLabelText(/organization name/i), { target: { value: 'Fabrikam' } })
    fireEvent.change(screen.getByLabelText(/initial department/i), { target: { value: 'People' } })
    fireEvent.click(screen.getByRole('button', { name: /create organization/i }))

    await waitFor(() => expect(organizationAdminApi.createOrganization).toHaveBeenCalledWith({
      name: 'Fabrikam',
      initialDepartmentName: 'People',
    }))
    expect(await screen.findByRole('option', { name: 'Fabrikam' })).toBeTruthy()
    expect((screen.getByLabelText(/^organization$/i) as HTMLSelectElement).value).toBe(newOrganization.id)
  })

  it('hides global organization creation from a scoped Organization Admin', async () => {
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin={false} />)
    await screen.findByRole('option', { name: 'Contoso' })

    expect(screen.queryByRole('button', { name: /create organization/i })).toBeNull()
    activateTab(/delegated roles/i)
    expect(screen.queryByRole('option', { name: /organization admin/i })).toBeNull()
  })

  it('requires an explicit default from the requested memberships', async () => {
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin />)
    await screen.findByRole('option', { name: 'Contoso' })
    activateTab(/memberships/i)
    fireEvent.change(screen.getByLabelText(/user object id/i), { target: { value: objectId } })
    fireEvent.change(screen.getByLabelText(/active department ids/i), { target: { value: departmentId } })
    fireEvent.click(screen.getByRole('button', { name: /apply membership and default/i }))

    expect(screen.getByRole('alert').textContent).toMatch(/explicit default/i)
    expect(organizationAdminApi.registerMembership).not.toHaveBeenCalled()
  })

  it('applies a membership with its explicit default', async () => {
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin />)
    await screen.findByRole('option', { name: 'Contoso' })
    activateTab(/memberships/i)
    fireEvent.change(screen.getByLabelText(/user object id/i), { target: { value: objectId } })
    fireEvent.change(screen.getByLabelText(/active department ids/i), { target: { value: departmentId } })
    fireEvent.change(screen.getByLabelText(/explicit default department/i), { target: { value: departmentId } })
    fireEvent.click(screen.getByRole('button', { name: /apply membership and default/i }))

    await waitFor(() => expect(organizationAdminApi.registerMembership).toHaveBeenCalledWith(
      organizationId,
      { userObjectId: objectId, departmentIds: [departmentId], defaultDepartmentId: departmentId },
    ))
    expect(screen.getByRole('status').textContent).toMatch(/explicit default updated/i)
  })

  it('confirms one targeted revocation and keeps a correlated failure visible', async () => {
    vi.mocked(organizationAdminApi.revokeRole).mockRejectedValue(
      new TalentMatchApiError('Assignment was not found.', 404, 'not_found', 'correlation-404'),
    )
    render(<OrganizationAdmin open onClose={vi.fn()} globalAdmin />)
    await screen.findByRole('option', { name: 'Contoso' })
    activateTab(/delegated roles/i)
    fireEvent.change(screen.getByLabelText(/assignment id/i), { target: { value: '70000000-0000-4000-8000-000000000001' } })
    fireEvent.click(screen.getByRole('button', { name: /revoke targeted role/i }))
    fireEvent.click(screen.getByRole('button', { name: /confirm change/i }))

    await waitFor(() => expect(organizationAdminApi.revokeRole).toHaveBeenCalledWith(
      organizationId,
      '70000000-0000-4000-8000-000000000001',
    ))
    expect(screen.getByRole('alert').textContent).toMatch(/correlation-404/i)
  })
})