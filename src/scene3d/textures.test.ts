import { describe, expect, it } from 'vitest'
import { screenKindFor } from './textures.ts'

describe('office monitor content', () => {
  it('maps recognized agents and roles to suitable private-safe screen themes', () => {
    expect(screenKindFor('apin', 'Backend Engineer')).toBe('backend')
    expect(screenKindFor('yanuar', 'Frontend Engineer')).toBe('frontend')
    expect(screenKindFor('arub', 'Infrastructure Engineer')).toBe('infra')
    expect(screenKindFor('andri', 'QA Engineer')).toBe('qa')
    expect(screenKindFor('evan', 'QC Engineer')).toBe('qc')
    expect(screenKindFor('rey', 'Orchestrator')).toBe('orchestrator')
    expect(screenKindFor('unknown-agent', 'Researcher')).toBe('general')
  })
})
