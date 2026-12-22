import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { AgentResearchContext, Contact, Conversation, ResearchReadReceipt, ResearchContextSnapshot } from '@research-agent-platform/contracts'
import type { ChatService, TurnInput } from './chat.js'
import { ResearchLibraryService } from './research-library.js'

export const researchLibrarySystem = PERSONAL_ASSISTANT_PROMPTS.library

export function captureResearchSnapshot(s:ChatService,agent:Contact,group:Conversation,input:TurnInput):ResearchContextSnapshot|undefined {
  // Binding an owner's private material is never a grant to another caller,
  // group participants, a delegated external endpoint or an Agent publisher.
  if (!input.dailyChat || input.purpose || input.assistantMode || input.externalAgent ||
    !['personal','direct'].includes(group.kind) || group.ownerMemberId!==s.c.actor.id ||
    agent.identity.kind!=='personal_agent' || agent.identity.ownerMemberId!==s.c.actor.id) return undefined
  const context=new ResearchLibraryService(s.db,s.c.actor).retrieveForAgent(agent.id,'')
  return context.snapshot.collections.length?context.snapshot:undefined
}

export function retrieveResearchContext(s:ChatService,input:TurnInput,query:string):AgentResearchContext|undefined {
  if(!input.librarySnapshot)return undefined
  const library=new ResearchLibraryService(s.db,s.c.actor)
  library.validateSnapshot(input.librarySnapshot)
  return library.retrieveForAgent(input.librarySnapshot.agentId,query,input.librarySnapshot.collections.map(c=>c.id))
}

export function researchReadReceipt(context:AgentResearchContext,excerpts:AgentResearchContext['excerpts']):ResearchReadReceipt {
  return {status:excerpts.length?'excerpts':context.excerpts.length?'budget_limited':'no_match',
    retrieval:context.retrieval,collectionCount:context.snapshot.collections.length,
    characterCount:excerpts.reduce((n,e)=>n+e.text.length,0),omittedSources:context.excerpts.length-excerpts.length,
    sources:excerpts.map((e,i)=>({label:`R${i+1}`,filename:e.filename,citation:e.citation}))}
}

export function libraryHistoryCurrent(s:ChatService,input:TurnInput):boolean {
  if(!input.librarySnapshot)return true
  try {new ResearchLibraryService(s.db,s.c.actor).validateSnapshot(input.librarySnapshot);return true} catch {return false}
}
