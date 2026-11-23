// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApplicationsTable } from '@/components/ApplicationsTable'
import { downloadApplicationExport } from '@/lib/application-export'
import type { Application } from '@/types'

vi.mock('@/lib/application-export', () => ({
  downloadApplicationExport: vi.fn().mockResolvedValue(undefined),
}))

const application: Application = {
  applicationId: 'application-1',
  jobId: 'job-1',
  candidateRef: 'candidate-1',
  candidateName: 'Candidate One',
  status: 'Completed',
  createdAt: '2026-09-23T18:30:00.000Z',
  documents: [],
  finalScore: 90,
  finalDecision: 'Eligible',
  variance: 1,
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

async function openExportMenu() {
  const trigger = screen.getByRole('button', { name: 'Export longlist applications' })
  // Radix handles pointer-down / keyboard activation, not a click-only event.
  fireEvent.keyDown(trigger, { key: 'Enter' })
  expect(await screen.findByRole('menuitem', { name: 'Export as CSV' })).toBeInTheDocument()
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
}

describe('ApplicationsTable export menu', () => {
  it('shows CSV and XLSX options when the current view is exportable', async () => {
    render(
      <ApplicationsTable
        applications={[application]}
        onApplicationClick={() => undefined}
        exportContext={{ jobTitle: 'Platform Engineer', viewName: 'Longlist' }}
      />,
    )

    await openExportMenu()
    expect(screen.getByRole('menuitem', { name: 'Export as CSV' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Export as XLSX' })).toBeInTheDocument()
  })

  it.each(['CSV', 'XLSX'] as const)('exports only the displayed scoped rows, in displayed order, as %s', async format => {
    const newer: Application = {
      ...application,
      applicationId: 'application-2',
      candidateRef: 'candidate-2',
      candidateName: 'Candidate Two',
      createdAt: '2026-09-24T18:30:00.000Z',
      finalScore: 87.125,
    }
    render(
      <ApplicationsTable
        applications={[application, newer]}
        onApplicationClick={() => undefined}
        exportContext={{ jobTitle: 'Platform Engineer', viewName: 'Longlist' }}
      />,
    )

    expect(screen.getAllByRole('row').slice(1).map(row => row.textContent))
      .toEqual([expect.stringContaining('Candidate Two'), expect.stringContaining('Candidate One')])
    await openExportMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: `Export as ${format}` }))

    await waitFor(() => expect(downloadApplicationExport).toHaveBeenCalledExactlyOnceWith(
      [newer, application], 'Platform Engineer', 'Longlist', format.toLowerCase(),
    ))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export longlist applications' })).toBeEnabled())
  })

  it('does not show the menu for views that do not opt in', () => {
    render(
      <ApplicationsTable
        applications={[application]}
        onApplicationClick={() => undefined}
      />,
    )

    expect(screen.queryByRole('button', { name: /Export .* applications/i })).not.toBeInTheDocument()
    expect(downloadApplicationExport).not.toHaveBeenCalled()
  })
})
