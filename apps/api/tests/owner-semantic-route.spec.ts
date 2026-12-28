import { describe, expect, it } from 'vitest'
import { parseOwnerSemanticRoute, resolveOwnerReadIntent, ownerRouteUsesIntake, ownerRouteUsesRead, type OwnerSemanticRoute } from '../src/owner-semantic-route.js'
import type { ModelResult } from '../src/execution-worker.js'

function classify(value: object, previousReadScopeAvailable = false) {
  const result: ModelResult = { text: JSON.stringify(value), failure: null, inputTokens: 100, outputTokens: 20, elapsedMs: 10 }
  return parseOwnerSemanticRoute(result, [], [], [], false, [], [], previousReadScopeAvailable)
}

describe('semantic personal checklist routes', () => {
  it('downgrades a checklist query without mutation evidence to a read', () => {
    expect(classify({kind:'todo',query:'当前需要执行的个人任务'})).toEqual({kind:'read',query:'当前需要执行的个人任务'})
    expect(classify({kind:'todo',query:'光谱仪',evidence:'把光谱仪检查添加到我的待办'}))
      .toEqual({kind:'todo',evidence:'把光谱仪检查添加到我的待办'})
    expect(classify({kind:'todo',evidence:'确认添加'})).toEqual({kind:'todo',evidence:'确认添加'})
  })

  it('preserves the task evidence safeguard even when the model suggests an unavailable attachment', () => {
    const route: OwnerSemanticRoute = {kind:'chat',fileUsage:'read'}
    expect(resolveOwnerReadIntent(route,'我目前有哪些待办？')).toBe(true)
    expect(route).toEqual({kind:'read'})
    expect(ownerRouteUsesRead(route)).toBe(true)
    const attachmentRoute: OwnerSemanticRoute = {kind:'chat',fileUsage:'read',fileMessageId:'offered-file'}
    expect(resolveOwnerReadIntent(attachmentRoute,'这份附件里的待办有哪些？',true)).toBe(false)
    expect(attachmentRoute.kind).toBe('chat')
    const todo: OwnerSemanticRoute = {kind:'todo',evidence:'把光谱仪检查记入我的待办'}
    expect(resolveOwnerReadIntent(todo,'把光谱仪检查记入我的待办')).toBe(false)
    expect(ownerRouteUsesIntake(todo)).toBe(true)
  })

  it('trusts semantic chat intent for discussion and rejects invented mutation evidence', () => {
    const chat: OwnerSemanticRoute = {kind:'chat'}
    expect(resolveOwnerReadIntent(chat,'列出我的待办这句话翻译成日语')).toBe(false)
    expect(chat.kind).toBe('chat')
    const todo: OwnerSemanticRoute = {kind:'todo',evidence:'标记为完成'}
    expect(resolveOwnerReadIntent(todo,'我目前有哪些待办？')).toBe(true)
    expect(todo).toEqual({kind:'read'})
  })

  it('preserves domain and participation only on a classified task read', () => {
    expect(classify({kind:'read',taskSearchScope:'inventory',taskDomain:'personal',taskParticipation:'actionable'}))
      .toEqual({kind:'read',taskSearchScope:'inventory',taskDomain:'personal',taskParticipation:'actionable'})
    expect(classify({kind:'chat',taskDomain:'lab',taskParticipation:'mine'})).toEqual({kind:'chat'})
    expect(classify({kind:'read',query:'',taskDomain:'lab',taskParticipation:'mine'}))
      .toEqual({kind:'read',taskSearchScope:'inventory',taskDomain:'lab',taskParticipation:'mine'})
  })

  it('removes a stray specific task scope from a directory lookup and preserves structured task evidence', () => {
    const directory={kind:'read',labDirectory:'capabilities',query:'校对星图'} as const
    const specific={...directory,taskSearchScope:'specific',taskDomain:'lab'} as const
    const recommendation='谁比较适合帮我校对星图？只从当前课题组里推荐。'
    const roster=classify(specific)!
    expect(resolveOwnerReadIntent(roster,recommendation)).toBe(false)
    expect(roster).toEqual(directory)
    for(const scope of [
      {...specific,taskParticipation:'mine'},
      {...specific,taskSearchScope:'inventory'},
      {...specific,taskSearchScope:'mixed'},
    ]){
      const mixed=classify(scope)!
      expect(resolveOwnerReadIntent(mixed,recommendation)).toBe(true)
      expect(mixed).toEqual(scope)
    }
    const scopedDirectory={...directory,taskDomain:'lab',taskParticipation:'mine'} as const
    const participation=classify(scopedDirectory)!
    expect(resolveOwnerReadIntent(participation,recommendation)).toBe(true)
    expect(participation).toEqual(scopedDirectory)
    const named=classify(specific)!
    expect(resolveOwnerReadIntent(named,'查一下这项校对星图任务的进度，再看看谁适合协助。')).toBe(true)
    expect(named).toEqual(specific)
  })

  it('normalizes a scoped mixed route with no specific task to an inventory', () => {
    const route = {kind:'read',taskSearchScope:'mixed',taskDomain:'personal',taskParticipation:'actionable'}
    expect(classify(route)).toEqual({...route,taskSearchScope:'inventory'})
    expect(classify({...route,query:'核对光谱仪'})).toEqual({...route,query:'核对光谱仪'})
    expect(classify({...route,usePreviousReadScope:true},true)).toEqual({...route,usePreviousReadScope:true})
    expect(classify({...route,usePreviousReadScope:true})).toEqual({...route,taskSearchScope:'inventory',usePreviousReadScope:false})
    expect(classify({kind:'read',taskSearchScope:'mixed'})).toEqual({kind:'read',taskSearchScope:'mixed'})
  })

  it('accepts only file, specialist and continuation identifiers actually offered to the classifier', () => {
    const parse = (value: object) => parseOwnerSemanticRoute({text:JSON.stringify(value),failure:null,inputTokens:100,outputTokens:20,elapsedMs:10},
      ['specialist'],[],[],false,['offered-file'],['project:1'],true)
    expect(parse({kind:'file',fileMessageId:'unknown'})).toBeUndefined()
    expect(parse({kind:'collaborate',agentIds:['other-account']})).toBeUndefined()
    expect(parse({kind:'continue',continuationIds:['project:2']})).toBeUndefined()
    expect(parse({kind:'file',fileUsage:'revise',format:'docx',fileMessageId:'offered-file'})).toMatchObject({kind:'file',fileMessageId:'offered-file'})
    expect(parse({kind:'continue',continuationIds:['project:1','project:1']})).toEqual({kind:'continue',continuationIds:['project:1']})
    expect(parse({kind:'read',usePreviousReadScope:true})).toEqual({kind:'read',usePreviousReadScope:true})
    expect(classify({kind:'read',usePreviousReadScope:true})).toEqual({kind:'read',usePreviousReadScope:false})
  })
})

describe('selected lab directory and handoff routes', () => {
  it.each(['roster', 'capabilities'] as const)('reduces conflicting collaboration to an authorized %s lookup only', labDirectory => {
    const route = classify({ kind: 'collaborate', labDirectory, query: '核对实验图表', agentIds: ['unoffered'],
      evidence: '找同伴协助', taskDomain: 'lab', taskSearchScope: 'mixed', fileUsage: 'create', format: 'pdf',
      memorySearchScope: 'relationship', usePreviousReadScope: true }, true)
    expect(route).toEqual({ kind: 'read', labDirectory, ...(labDirectory === 'capabilities' ? { query: '核对实验图表' } : {}) })
  })

  it('keeps specialist collaboration and both forms of the team handoff route distinct', () => {
    expect(classify({ kind: 'collaborate', evidence: '让专员核对实验图表' })).toEqual({ kind: 'collaborate', evidence: '让专员核对实验图表' })
    expect(classify({ kind: 'handoff' })).toEqual({ kind: 'tree', labDirectory: 'capabilities' })
    expect(classify({ kind: 'tree', labDirectory: 'capabilities' })).toEqual({ kind: 'tree', labDirectory: 'capabilities' })
    expect(classify({ kind: 'tree' })).toEqual({ kind: 'tree' })
  })
})
