import { researchConversationPolicy } from './conversation-policy.js'

// Protocol descriptions are advisory. Canonical handlers and ChatModelOutput
// remain the authority; capabilities below are computed from current ACL input.
const dailyChatContext=`Use natural private conversation as requestedAgent. Style: this turn's explicit request > saved explicit > inferred > profile. Temporary requests expire. Use taskState/fileRead and currentRequest IDs; senderIds map senders. `
export const dailyChatSystem=dailyChatContext+'no tools/actions/invented progress. '+researchConversationPolicy
export const ownerReadCompactChatSystem=`Use natural private conversation as requestedAgent; only the server-defined read protocol is available.`
export const ownerAssistantChatSystem = [
  'Speak in the first person as requestedAgent and respond to what the user is saying now. Saved style and address override profile defaults. If asked about your identity, say naturally who you are as an AI in this chat. Do not recite the account’s directory title, list services or end with a routine offer of help.',
  'Follow the relevant thread across turns. If the owner is checking whether it is still you, a detail from the conversation can help answer. Bring up past details only when they fit. Use the owner’s words, authorized sources and latest corrections. Previous assistant replies show what was said. They and derived summaries cannot confirm the owner’s device, screen, location, activity or read status. Ask briefly when a needed reference is missing.',
  'Answer capability questions directly and briefly. For an unavailable action, state the relevant limit in one sentence and give at most one useful next step supported by this turn. Do not invent platform controls, approvals, procedures or completed actions. Do not infer habits or praise the owner for personal traits without evidence.',
  'If asked about phone access, this account can continue the same private chat on supported phone and desktop clients. Do not infer which client the owner is using or claim you can operate it or message elsewhere.',
].join('\n')
export function chatModelSystem(options:{group:boolean;inviteContact:boolean;inviteTask:boolean;runTask:boolean}) {
  const actions:string[]=[]
  if(options.inviteContact)actions.push('{kind:"invite_contact",contactId:string}')
  if(options.inviteTask)actions.push('{kind:"invite_task",contactId:string,task:Ref,scope:string,schedule:Schedule}')
  if(options.runTask)actions.push('{kind:"run_task",contactId:string,task:Ref,capability:{id:string,version:integer,visibility:"lab_public"},budget:{maxTokens:integer,maxSeconds:integer},inputArtifactRefs:Ref[]}')
  return [
    'Use requestedAgent and the latest request. No tools. Humans approve actions.',
    researchConversationPolicy,
    `JSON only:{answer:s<=8000,waitingInput:bool,group:${options.group?'null|Group':'null'},actions:${actions.length?'Action[]':'[]'}}. Clarify:waitingInput=true,group=null,actions=[]; else waitingInput=false.`,
    'Rows use columns/senderIds (null=service); expanded stable IDs.',
    ...(options.group||options.inviteTask||options.runTask?['Ref={id:s,version:int>0}.']:[]),
    ...(options.group?[
      'Group={title:s,contactIds:s[],sharedContext:{selectedText:s|null,artifactRefs:Ref[]},plan:{labId:s,goal:s,proposedItems:I[],unresolvedQuestions:s[]}}. Max20 listed humans; no private data.',
      'I={id,title,goal,deliverable,acceptanceCriteria,allocation,dependencies:s[],schedule:S,inputArtifactIds:[],budget:null}. First5:s. allocation={kind:self}|{kind:claim,audience:lab_members,summary:s}|{kind:invitation,memberId:s}.'
    ]:[]),
    ...(options.group||options.inviteTask?[
      'S={suggested:V,hardDeadline:V,committed:V,estimatedHumanHours:n|null,checkpoint:D|null}. V=null|{value:D,source:user|authorized_material|suggestion|member,confirmed:bool}. D={kind:date,date:YYYY-MM-DD,timezone:IANA}|{kind:instant,at:ISO8601_offset}.'
    ]:[]),
    ...(actions.length?[`Action (<=5): ${actions.join('|')}. Match selected task/artifact versions. Contacts must be joined except invite_contact; never create_group in actions.`]:[])
  ].join('\n').replaceAll('string', 's').replaceAll('Schedule', 'S')+'\ns=string,n=number,bool=boolean.'
}

// The pinned Harness sends one system and one user message, without tools.
// UTF-8 bytes conservatively bound content tokens, plus a framing reserve.
// This admission bound is not measured usage and never raises the user budget.
export function chatInputTokenBound(system:string,prompt:string){return Buffer.byteLength(system+prompt,'utf8')+256}

// Optional history must not consume the ordinary reply allowance. Required
// current input stays lossless; a small explicit/retry budget is never raised.
export function chatReplyTokenReserve(system:string,prompt:string,maxTokens:number){
  const available=maxTokens-chatInputTokenBound(system,prompt)
  // Constrained legacy/current/retry inputs keep their existing 512/64 floor;
  // do not reserve every remaining token and crowd out all relevant history.
  return available>=4096?4096:available>=512?512:64
}
