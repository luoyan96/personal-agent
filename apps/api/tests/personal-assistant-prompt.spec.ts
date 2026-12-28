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

  it('specifies team preview shape without sample titles that can leak into proposals', () => {
    const handoff = PERSONAL_ASSISTANT_PROMPTS.treeHandoff
    expect(handoff).toContain('Use the language of currentRequest for titles and clarification')
    expect(handoff).toContain('Preserve explicitly named project and task titles verbatim')
    expect(handoff).toContain('No extra fields at any level')
    expect(handoff).toContain('project = 0, first task = 1, second task = 2')
    expect(handoff).toContain('set dependsOn to [1] on the second task')
    expect(handoff).toContain('Omit dependsOn for independent work')
    expect(handoff).not.toMatch(/new root project|organize source material|draft the notice/)
  })

  it('routes team splits with recommendations or dependencies to handoff even for preview only', () => {
    expect(ownerSemanticRouteSystem).toContain('standalone skills or member recommendations')
    expect(ownerSemanticRouteSystem).toContain('handoff: the user explicitly requests splitting specific team work with member recommendations, planned collaboration, or task dependencies')
    expect(ownerSemanticRouteSystem).toContain('Use read + roster for names/counts, even when seeking help')
    expect(ownerSemanticRouteSystem).toContain('"想找搭档，咱们课题组有哪些人？" -> {"kind":"read","labDirectory":"roster"}')
    expect(ownerSemanticRouteSystem).toContain('Use handoff even for preview only or pending confirmation')
    expect(ownerSemanticRouteSystem).toContain('tree: draft team hierarchy or task titles only')
  })
})
