import { describe, expect, it } from 'vitest'
import { PLATFORM_WORK_RULE } from '@research-agent-platform/contracts'
import {
  assemblePersonalAssistant,
  compilePromptText,
  personalAssistantPromptBundle,
  PromptBudgetError,
} from '../src/personal-assistant-prompt.js'

const bundle = personalAssistantPromptBundle
const data = {
  currentRequest: { messageIds: ['msg_1'] },
  requestedAgent: { id: 'agent_1', displayName: '个人助理' },
  personalMemories: [{ id: 'memory_1', content: '先给结论' }],
  memories: [],
  currentTopic: { context: '在选实验方案' },
}

describe('personal assistant prompt assembly', () => {
  it('assembles the platform rule, contract, owner mode and default persona once', () => {
    const assembled = assemblePersonalAssistant({ bundle, data })
    expect(assembled.receipt).toMatchObject({ mode: 'owner', personaSource: 'default' })
    expect(assembled.system.split(PLATFORM_WORK_RULE.content).length - 1).toBe(1)
    expect(assembled.system).toContain('Personal assistant contract')
    expect(assembled.system).toContain('Owner mode')
    expect(assembled.system).toContain('科研搭档')
    expect(JSON.parse(assembled.prompt)).toEqual(data)
    expect(assembled.receipt.systemBytes).toBe(Buffer.byteLength(assembled.system, 'utf8'))
  })

  it('uses the user persona when it is nonempty', () => {
    const assembled = assemblePersonalAssistant({ bundle, data, persona: '  自定义人格  ' })
    expect(assembled.system).toContain('自定义人格')
    expect(assembled.receipt.personaSource).toBe('profile')
  })

  it('rejects a persona over the layer budget', () => {
    expect(() => assemblePersonalAssistant({ bundle, data, persona: '长'.repeat(1_000) }))
      .toThrow(PromptBudgetError)
  })

  it('compiles Markdown headings to plain text', () => {
    expect(compilePromptText('# 标题\n\n正文')).toBe('标题\n\n正文')
  })
})
