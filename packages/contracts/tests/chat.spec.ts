import { describe, expect, it } from 'vitest'
import { AgentTurn, AgentTurnProgress, ChatMessage, CreatedAgentReceipt, ChatActionPayload, SendChatMessage, routes } from '../src/index.js'

describe('CHAT1 dispatch and sharing boundaries', () => {
  it('accepts long assistant drafts and replies without expanding human or service messages', () => {
    const text = '长'.repeat(32000)
    const reply = { id:'message_a', conversationId:'conversation_a', sequence:1, senderContactId:'agent_a',
      origin:'model', text, mentions:[], resources:[], actionIds:[], turnId:'turn_a', createdAt:'2026-12-23T00:00:00Z' }
    const progress = { turnId:reply.turnId, conversationId:reply.conversationId, inputMessageIds:['message_b'],
      phase:'streaming', text, revision:2, finalMessageId:null, supersededByTurnId:null, updatedAt:reply.createdAt }
    expect(ChatMessage.parse(reply).text).toBe(text)
    expect(AgentTurnProgress.parse(progress).text).toBe(text)
    expect(ChatMessage.safeParse({...reply,text:text+'字'}).success).toBe(false)
    expect(AgentTurnProgress.safeParse({...progress,text:text+'字'}).success).toBe(false)
    for (const origin of ['human','service']) {
      expect(ChatMessage.safeParse({...reply,origin,text:text.slice(0,8000)}).success).toBe(true)
      expect(ChatMessage.safeParse({...reply,origin,text:text.slice(0,8001)}).success).toBe(false)
    }
    expect(SendChatMessage.safeParse({text:text.slice(0,8001)}).success).toBe(false)
  })
  it('preserves historical ordinary turn shape and limits creation receipts to actual contact pointers', () => {
    const historical={id:'turn_a',conversationId:'conversation_a',inputMessageId:'message_a',agentContactId:'agent_a',status:'queued',failure:null,availability:{status:'available',reason:null},outputMessageId:null,usage:null,budget:{maxTokens:4000,maxSeconds:90},remainingBudget:{maxTokens:4000,maxSeconds:90},allowedActions:[],version:1,createdAt:'2026-10-05T00:00:00Z',updatedAt:'2026-10-05T00:00:00Z'}
    expect(AgentTurn.parse(historical)).toEqual(historical)
    const receipt={contactId:'agent_b',conversationId:'direct_b',displayName:'区块链助手',reused:false}
    expect(AgentTurn.parse({...historical,purpose:'create_agent',createdAgent:receipt,status:'succeeded'}).createdAgent).toEqual(receipt)
    expect(CreatedAgentReceipt.safeParse({...receipt,ownerId:'someone_else'}).success).toBe(false)
    expect(AgentTurn.safeParse({...historical,purpose:'execute_tool'}).success).toBe(false)
  })
  it('requires an explicit agent and budget without dispatching ordinary mentions', () => {
    expect(SendChatMessage.safeParse({ text: '@李 看一下', mentions: [{ contactId: 'human_li', start: 0, end: 2 }] }).success).toBe(true)
    expect(SendChatMessage.safeParse({ text: 'hello', intent: 'ask_agent' }).success).toBe(false)
    expect(SendChatMessage.safeParse({ text: 'hello', agentContactId: 'agent_a' }).success).toBe(false)
    expect(SendChatMessage.safeParse({ text: 'hello', intent: 'ask_agent', agentContactId: 'agent_a', budget: { maxTokens: 1000, maxSeconds: 30 } }).success).toBe(true)
  })
  it('rejects ambiguous ranges and spoofed sender, status or model commands', () => {
    expect(SendChatMessage.safeParse({ text: 'hello', senderContactId: 'other' }).success).toBe(false)
    expect(SendChatMessage.safeParse({ text: 'hello', mentions: [{ contactId: 'a', start: 0, end: 6 }] }).success).toBe(false)
    expect(SendChatMessage.safeParse({ text: 'hello', mentions: [{ contactId: 'a', start: 0, end: 3 }, { contactId: 'b', start: 2, end: 4 }] }).success).toBe(false)
    expect(ChatActionPayload.safeParse({ kind: 'execute', command: 'arbitrary shell' }).success).toBe(false)
  })
  it('bounds group fanout to five explicitly mentioned distinct Agents and a single aggregate budget',()=>{
    const batch={text:'@甲 @乙 你好',mentions:[{contactId:'agent_a',start:0,end:2},{contactId:'agent_b',start:3,end:5}],intent:'ask_agent',agentContactIds:['agent_a','agent_b'],budget:{maxTokens:32000,maxSeconds:180}}
    expect(SendChatMessage.safeParse(batch).success).toBe(true)
    for(const value of [{...batch,agentContactId:'agent_a'},{...batch,mentions:[]},{...batch,intent:'chat'},{...batch,agentContactIds:['agent_a','agent_a']},{...batch,agentContactIds:Array.from({length:6},(_,i)=>`agent_${i}`)}])expect(SendChatMessage.safeParse(value).success).toBe(false)
  })
  it('requires explicit selected sharing and version-bound plan for group proposals', () => {
    const payload = { kind: 'create_group', title: '合成任务群', plan: { id: 'plan_a', version: 1 }, contactIds: ['human_a'], sharedContext: { selectedText: null, artifactRefs: [] } }
    expect(ChatActionPayload.safeParse(payload).success).toBe(true)
    expect(ChatActionPayload.safeParse({ ...payload, sharedContext: { shareAllHistory: true } }).success).toBe(false)
    expect(ChatActionPayload.safeParse({ ...payload, plan: { id: 'plan_a' } }).success).toBe(false)
  })
  it('marks all CHAT1 endpoints implemented with the service milestone', () => {
    const chat = Object.values(routes).filter(r => r.stage === 'CHAT1')
    expect(chat).toHaveLength(138)
    for (const r of chat) expect(r.implemented).toBe(true)
    for (const [route, method, path] of [
      [routes.chatTurnLive, 'GET', '/chat/turns/{id}/live'],
      [routes.taskHomePreferences, 'GET', '/me/task-home'],
      [routes.updateTaskHomePreferences, 'POST', '/me/task-home'],
      [routes.personalWorkContent, 'GET', '/work/tasks/{id}/content/{contentId}'],
      [routes.expandPersonalTodo, 'POST', '/work/tasks/{id}/expand'],
      [routes.personalCollaborationPlan, 'GET', '/work/team-tasks/{id}/shared-plan'],
      [routes.confirmAssistantWorkbenchJob, 'POST', '/work/tasks/{id}/workbench-authorization'],
      [routes.assistantRelationshipMemories, 'GET', '/me/assistant-relationship-memories'],
      [routes.updateAssistantRelationshipMemory, 'POST', '/me/assistant-relationship-memories/{id}'],
      [routes.assistantTopicInspection, 'GET', '/me/assistant-topic-inspection'],
      [routes.assistantProactiveSettings, 'GET', '/me/assistant-proactive-settings'],
      [routes.updateAssistantProactiveSettings, 'POST', '/me/assistant-proactive-settings'],
      [routes.assistantLiteratureRecommendations, 'GET', '/me/literature/recommendations'],
      [routes.workbenchLiteratureRecommendations, 'GET', '/me/literature/recommendations/workbench'],
      [routes.refreshWorkbenchLiteratureRecommendations, 'POST', '/me/literature/recommendations/workbench'],
      [routes.assistantWorkbenchJobs, 'GET', '/me/workbench-jobs'],
      [routes.createPersonalTodo, 'POST', '/work/todos'],
      [routes.updatePersonalTodo, 'POST', '/work/tasks/{id}/todo'],
      [routes.reopenPersonalTodo, 'POST', '/work/tasks/{id}/reopen'],
      [routes.completePersonalTodo, 'POST', '/work/tasks/{id}/complete'],
      [routes.assistantWorkbenchSetups, 'GET', '/me/workbench-setups'],
      [routes.updateAssistantWorkbenchSetup, 'POST', '/work/tasks/{id}/workbench-setup'],
      [routes.assistantWorkbenchChatSource, 'GET', '/work/tasks/{id}/workbench-setup/chat-original/{messageId}'],
      [routes.blockAssistantWorkbenchJob, 'POST', '/work/tasks/{id}/workbench-job/blocked'],
      [routes.myResearchDirections, 'GET', '/me/research-directions'],
      [routes.updateMyResearchDirections, 'POST', '/me/research-directions'],
      [routes.labResearchDirections, 'GET', '/labs/{id}/research-directions'],
      [routes.updateLabResearchDirections, 'POST', '/labs/{id}/research-directions'],
    ] as const) {
      expect(route).toMatchObject({ stage: 'CHAT1', access: 'session', method, path: `/api/v1${path}`, idempotent: method === 'POST' })
    }
    expect(routes.assistantWorkbenchChatSourceContent).toMatchObject({
      stage: 'CHAT1', access: 'session', method: 'POST', path: '/api/v1/work/tasks/{id}/workbench-setup/chat-original', idempotent: false,
    })
    expect(routes.assistantWorkbenchLearnedGuidance).toMatchObject({
      stage: 'CHAT1', access: 'session', method: 'POST', path: '/api/v1/work/tasks/{id}/workbench-learned-guidance', idempotent: false,
    })
    expect(routes.assistantWorkbenchChatSourceContent.response.safeParse(new Uint8Array([120])).success).toBe(true)
  })
})
