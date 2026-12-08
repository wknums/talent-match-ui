import { describe, expect, it } from 'vitest'
import type { RubricEnvelope } from '../../src/types/index'
import { createLegacyConversionProposal, parseRubricEnvelope, projectDesiredCriteria, projectLegacyRubric, projectMustHaves } from '../../server/services/rubric-conversion'

describe('Stack A rubric conversion', () => {
  it('creates a reviewable legacy conversion proposal', () => {
    const proposal = createLegacyConversionProposal(
      [
        { id: 'legacy-1', name: 'Technical Skills', description: 'Expert SQL experience; Expert Python experience', weight: 0.6 },
        { id: 'legacy-2', name: 'Communication', description: 'Present clearly', weight: 0.4 },
      ],
      [{ id: 'm1', criterion: 'Expert SQL experience', description: '' }, { id: 'm2', criterion: 'Expert Python experience', description: '' }],
      [{ id: 'd1', qualification: 'Present clearly', description: '' }],
      'legacy-v1',
    )

    expect(proposal.schemaVersion).toBe('rubric-v2')
    expect(proposal.legacySourceVersionId).toBe('legacy-v1')
    expect(projectLegacyRubric(proposal)).toHaveLength(2)
    expect(projectMustHaves(proposal)).toHaveLength(2)
    expect(projectDesiredCriteria(proposal)).toHaveLength(1)
  })

  it('rejects ambiguous or malformed stored itemized rubrics instead of interpreting them inconsistently', () => {
    expect(() => parseRubricEnvelope('{"schemaVersion":"rubric-v2","SchemaVersion":"rubric-v3","categories":[],"items":[]}'))
      .toThrow(/ambiguous rubric property/i)
    expect(() => parseRubricEnvelope('{"SchemaVersion":"rubric-v2","Categories":[],"Items":null}'))
      .toThrow(/categories and items arrays/i)
  })

  it.each([
    ['Original extracted wording', 'Original extracted wording'],
    ['', 'Edited requirement'],
    [undefined, 'Edited requirement'],
  ])('matches SharePoint stored criteria descriptions for source text %s', (sourceText, description) => {
    const envelope: RubricEnvelope = {
      schemaVersion: 'rubric-v2',
      categories: [{ id: 'cat', name: 'Skills', weight: 1, order: 0 }],
      items: [
        { id: 'must', categoryId: 'cat', text: 'Edited requirement', sourceText, requirementType: 'must_have', order: 0, reviewStatus: 'confirmed', createdFrom: 'extracted' },
        { id: 'desired', categoryId: 'cat', text: 'Edited requirement', sourceText, requirementType: 'desired', order: 1, reviewStatus: 'confirmed', createdFrom: 'extracted' },
      ],
    }

    expect(projectLegacyRubric(envelope)[0].description).toBe('Edited requirement; Edited requirement')
    expect(projectMustHaves(envelope)).toEqual([{ id: 'must', criterion: 'Edited requirement', description }])
    expect(projectDesiredCriteria(envelope)).toEqual([{ id: 'desired', qualification: 'Edited requirement', description }])
  })
})
