import type { DatabaseSync } from 'node:sqlite'
import { PLATFORM_WORK_RULE, PLATFORM_WORK_RULE_COMPACT, PLATFORM_WORK_RULE_DIALOGUE, WorkRule } from '@research-agent-platform/contracts'
import { compose, entrySize, type Entry } from '@research-agent-platform/constitution'
import { createHash } from 'node:crypto'
import { workRuleEvidenceExists } from './work-rule-feedback.js'

type ScopedEntry = Entry & { readonly scope: 'platform' | 'lab' | 'project' | 'personal'; readonly scopeId?: string }
type RulesScope = { readonly labId?: string; readonly projectIds?: readonly string[]; readonly memberId?: string }

/** 一条已装配规则的定位信息，层与版本齐备才能判断它覆盖了谁、又被谁覆盖。 */
export type RuleTrace = {
  readonly id: string
  readonly layer: Entry['layer']
  readonly kind: Entry['kind']
  readonly title: string
  readonly version: string | number
  readonly scope: ScopedEntry['scope']
  readonly scopeId?: string
}
export type RulesContext = {
  readonly text: string
  readonly bytes: number
  readonly omitted: readonly string[]
  readonly ruleIds: readonly string[]
  readonly rules: readonly RuleTrace[]
  readonly fingerprint: string
  readonly teamText: string
  readonly compactText: string
  readonly dialogueText: string
}
/** 各层规则条数，写成一行便于在回执里对比层级分布。 */
export function layerCounts(rules: readonly RuleTrace[]):string{
  const count=(layer:Entry['layer'])=>rules.filter(rule=>rule.layer===layer).length
  return `system:${count('system')}/lab:${count('lab')}/personal:${count('personal')}`
}
const platformEntry = (): ScopedEntry => ({ id:'platform-work-rule',version:PLATFORM_WORK_RULE.version,layer:'system',kind:'rule',scope:'platform',title:'平台规则',content:PLATFORM_WORK_RULE.content })
const ruleEntry = (rule: WorkRule, layer: Entry['layer']): ScopedEntry => ({id:rule.id,version:rule.version,layer,kind:'rule',scope:rule.scope,scopeId:rule.scopeId,title:rule.title,content:rule.content})

/** A lab-wide conversation never inherits another project's private instructions. */
export function constitutionEntries(db: DatabaseSync, labId: string, projectIds?: string | readonly string[]): ScopedEntry[] {
  const entries: ScopedEntry[] = [platformEntry()]
  const projects = typeof projectIds === 'string' ? [projectIds] : projectIds ?? []
  const rows=db.prepare(`SELECT document FROM work_context_records WHERE lab_id=? AND ((scope='lab' AND scope_id=?) OR
    (scope='project' AND scope_id IN (SELECT value FROM json_each(?)))) ORDER BY scope,scope_id,id`).all(labId,labId,JSON.stringify(projects))
  for(const row of rows){
    const rule=WorkRule.parse(JSON.parse(String(row.document)))
    if(rule.kind==='rule'&&rule.status==='active'&&(rule.scope==='lab'&&rule.scopeId===labId||rule.scope==='project'&&projects.includes(rule.scopeId))&&workRuleEvidenceExists(db,rule))entries.push(ruleEntry(rule,'lab'))
  }
  return entries
}
export function entryBytes(layer:Entry['layer'],title:string,version:string|number,content:string,id='measure'):number{
  return entrySize({id,version,layer,kind:'rule',title,content})
}
export function activeRuleBytes(db:DatabaseSync,labId:string,excludeId?:string,projectIds?:string|readonly string[]):number{
  return constitutionEntries(db,labId,projectIds).filter(e=>e.id!==excludeId).reduce((sum,e)=>sum+entryBytes(e.layer,e.title,e.version,e.content,e.id),0)
}
function render(entries:readonly ScopedEntry[],omitted:readonly string[]):RulesContext{
  const scoped=entries.some(e=>e.layer==='lab'),personal=entries.some(e=>e.layer==='personal')
  const title=scoped?'工作规则（平台要求与适用团队规则优先于个人偏好；角色只影响表达）：\n':personal?'工作规则（平台与个人层；个人偏好不能覆盖平台或团队要求；角色只影响表达）：\n':'工作规则（平台层；个人偏好不能覆盖团队要求；角色只影响表达）：\n'
  const labels={platform:'平台',lab:'课题组',project:'项目',personal:'个人偏好'}
  const line=(e:ScopedEntry)=>`[${labels[e.scope]}·${e.title} v${e.version}] ${e.content}`
  const text=entries.length?title+entries.map(line).join('\n'):''
  const withPlatform=(content:string,compactLabel=false)=>entries.map(entry=>entry.scope==='platform'?
    compactLabel?content:line({...entry,content}):line(entry)).join('\n')
  const rules=entries.map(({content: _content,...rule})=>rule)
  return{text,compactText:withPlatform(PLATFORM_WORK_RULE_COMPACT),dialogueText:withPlatform(PLATFORM_WORK_RULE_DIALOGUE,true),
    bytes:Buffer.byteLength(text,'utf8'),omitted,ruleIds:entries.map(e=>e.id),rules,
    fingerprint:createHash('sha256').update(JSON.stringify(rules)).digest('hex'),teamText:entries.filter(e=>e.layer==='lab').map(line).join('\n')}
}
function assemble(entries:readonly ScopedEntry[]):RulesContext{
  // Mandatory constraints cannot disappear just to make a model call succeed.
  // Preferences retain the existing quota, independently of the shared constraints.
  const composeRules=(items:readonly ScopedEntry[])=>compose(items.map(({scope:_scope,scopeId:_id,...entry})=>entry))
  try{
    const required=entries.filter(e=>e.layer!=='personal'), personal=entries.filter(e=>e.layer==='personal')
    composeRules(required)
    composeRules([platformEntry(),...personal])
    return render(entries,[])
  }
  catch(error){if(error instanceof Error&&error.message.includes('段超过上下文预算'))throw Error('BUDGET_EXCEEDED');throw error}
}
/** Callers supply only the lab, project and audience identities established by their live ACL. */
export function effectiveRulesContext(db:DatabaseSync,scope:RulesScope={}):RulesContext {
  const shared=scope.labId?constitutionEntries(db,scope.labId,scope.projectIds):[platformEntry()]
  return assemble([...shared,...(scope.memberId?personalRuleEntries(db,scope.memberId):[])])
}
export function ruleVersions(rules:RulesContext):string {
  return rules.rules.map(rule=>`${rule.id}@${rule.version}`).join(',')
}
/** The collaboration plan and nearest team-tree project can both constrain an authorized task. */
export function taskRuleProjectIds(db:DatabaseSync,task:{id:string;labId:string;planId:string}):string[] {
  const parent=db.prepare(`WITH RECURSIVE path(id,parent_id,kind) AS (
    SELECT id,parent_id,kind FROM team_task_nodes WHERE task_id=? AND lab_id=?
    UNION SELECT n.id,n.parent_id,n.kind FROM team_task_nodes n JOIN path p ON n.id=p.parent_id
    WHERE n.lab_id=? AND p.kind!='project'
  ) SELECT id FROM path WHERE kind='project' ORDER BY id`).all(task.id,task.labId,task.labId)
  return [...new Set([task.planId,...parent.map(row=>String(row.id))])]
}
export function planningRulesContext(db:DatabaseSync,labId:string,projectId?:string,memberId?:string):RulesContext{
  return effectiveRulesContext(db,{labId,projectIds:projectId?[projectId]:undefined,memberId})
}
export function platformRulesContext():RulesContext{return assemble([platformEntry()])}
export function personalRuleEntries(db:DatabaseSync,memberId:string):ScopedEntry[]{
  return db.prepare('SELECT document FROM personal_work_rules WHERE member_id=? ORDER BY id').all(memberId).flatMap(row=>{
    const rule=WorkRule.parse(JSON.parse(String(row.document)))
    return rule.scope==='personal'&&rule.scopeId===memberId&&rule.kind==='rule'&&rule.status==='active'?[ruleEntry(rule,'personal')]:[]
  })
}
export function activePersonalRuleBytes(db:DatabaseSync,memberId:string,excludeId?:string):number{
  return [platformEntry(),...personalRuleEntries(db,memberId)].filter(e=>e.id!==excludeId).reduce((sum,e)=>sum+entryBytes(e.layer,e.title,e.version,e.content,e.id),0)
}
export type ConversationScope={readonly id:string;readonly kind:'personal'|'direct'|'group';readonly labId:string|null;readonly projectIds?:readonly string[]}
export function conversationRulesContext(db:DatabaseSync,conversation:ConversationScope,memberId?:string):RulesContext&{readonly ruleScope:'lab'|'platform'}{
  if(conversation.kind==='group')return conversation.labId?{...effectiveRulesContext(db,{labId:conversation.labId,projectIds:conversation.projectIds}),ruleScope:'lab'}:{...platformRulesContext(),ruleScope:'platform'}
  return{...effectiveRulesContext(db,{memberId}),ruleScope:'platform'}
}
