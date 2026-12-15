import { describe, expect, it } from 'vitest'
import { apply, inject, name } from '../src/agent-reasoning.js'

interface ReasoningHarness {
  restrictions: Array<{ allow: string[] }>
  disposals: number
  dispose: () => void
}

function harness(): ReasoningHarness {
  const state: ReasoningHarness = {
    restrictions: [],
    disposals: 0,
    dispose: () => {},
  }
  apply({
    tools: {
      restrict: (filter) => {
        state.restrictions.push(filter)
        return () => { state.disposals += 1 }
      },
    },
    effect: (factory) => {
      const disposer = factory() as (() => void) | undefined
      state.dispose = () => {
        state.disposals += 1
        disposer?.()
      }
      return () => {}
    },
  })
  return state
}

describe('agent-reasoning preset module', () => {
  it('identifies as the tool-free preset row module', () => {
    expect(name).toBe('dsh-soulmojito/reasoning')
    expect(inject).toEqual(['tools'])
  })

  it('installs one empty allow mask at mount and releases it on dispose', () => {
    const state = harness()
    expect(state.restrictions).toEqual([{ allow: [] }])
    expect(state.disposals).toBe(0)
    state.dispose()
    expect(state.disposals).toBe(2)
  })

  it('installs the mask without an effect seam', () => {
    const restrictions: Array<{ allow: string[] }> = []
    apply({
      tools: {
        restrict: (filter) => {
          restrictions.push(filter)
          return () => {}
        },
      },
    })
    expect(restrictions).toEqual([{ allow: [] }])
  })

  it('does nothing when the host exposes no restrict seam', () => {
    expect(() => apply({ tools: {} })).not.toThrow()
    expect(() => apply({})).not.toThrow()
  })

  it('logs a visible warning when the registry rejects the mask', () => {
    const warnings: string[] = []
    apply({
      tools: {
        restrict: () => { throw new Error('unknown global tool') },
      },
      logger: { warn: (message) => { warnings.push(message) } },
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('tools.restrict({ allow: [] }) failed: unknown global tool')
  })
})
