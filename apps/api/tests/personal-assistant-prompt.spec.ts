import { describe, expect, it } from 'vitest'
import { PLATFORM_WORK_RULE } from '@research-agent-platform/contracts'
import { ownerAssistantSystem } from '../src/personal-assistant-prompt.js'
import { PERSONAL_ASSISTANT_PROMPTS } from '../src/generated/personal-assistant-prompts.js'
import { ownerSemanticRouteSystem } from '../src/owner-semantic-route.js'
import { ownerReadProtocol } from '../src/owner-chat-protocol.js'
import { personalTodoSystem } from '../src/assistant-todos.js'
import { teamTreeSystem } from '../src/team-tree-proposal.js'

describe('personal assistant prompt assembly', () => {
  it('puts the projected workspace rules before the plain-text owner contract', () => {
    const rules = PLATFORM_WORK_RULE.content + '\n[个人] 合成个人规则'
    const system = ownerAssistantSystem(rules)
    expect(system.startsWith(rules + '\n\nPersonal assistant contract')).toBe(true)
    expect(system.split(PLATFORM_WORK_RULE.content)).toHaveLength(2)
    expect(system.indexOf('Owner mode')).toBeGreaterThan(system.indexOf('Personal assistant contract'))
    expect(system).toContain('Use plain text')
    expect(system).not.toContain('# Personal assistant contract')
    expect(system).not.toContain('"kind":"delegate"')
  })

  it('assembles only the selected protocol from centrally generated sources', () => {
    expect(ownerSemanticRouteSystem).toBe(PERSONAL_ASSISTANT_PROMPTS.route)
    expect(personalTodoSystem).toBe(PERSONAL_ASSISTANT_PROMPTS.todo)
    expect(teamTreeSystem).toBe(PERSONAL_ASSISTANT_PROMPTS.tree)
    const read = ownerReadProtocol({provider:'deepseek'})
    expect(read).toContain(PERSONAL_ASSISTANT_PROMPTS.readNative)
    expect(read).toContain(PERSONAL_ASSISTANT_PROMPTS.taskReadAnswer)
    expect(read).not.toContain(PERSONAL_ASSISTANT_PROMPTS.readFallback)
    expect(read).not.toContain(PERSONAL_ASSISTANT_PROMPTS.todo)
    expect(ownerReadProtocol({provider:'deepseek'},true)).not.toContain(PERSONAL_ASSISTANT_PROMPTS.readCatalog)
  })
})
