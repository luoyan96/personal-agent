import { randomUUID } from 'node:crypto'
import { WorkRule, PLATFORM_WORK_RULE, type WorkContext, type RequestFor, type workContextRoutes } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { personalWork } from './workspace.js'
import { isLabManager } from './invite-management.js'
import { fail } from './errors.js'
import { assertAllowed, decisionFor } from './subjects.js'
import { hash } from './auth.js'
import { activePersonalRuleBytes, activeRuleBytes, entryBytes, taskRuleProjectIds } from './constitution-context.js'
import { ruleBudget } from '@research-agent-platform/constitution'
import { workRuleEvidenceExists, workRuleFeedbackCurrent, workRuleWithVisibleFeedback } from './work-rule-feedback.js'

/** 生效规则会整体进入规划上下文，预算在写入侧挡住，装配侧的抛错只作兜底。 */
export function assertRuleBudget(db:ChatService['db'],labId:string,record:WorkRule){
  if(record.kind!=='rule'||record.status!=='active')return
 const projects=record.scope==='project'?[[record.scopeId]]:[[],...db.prepare("SELECT DISTINCT scope_id FROM work_context_records WHERE lab_id=? AND scope='project'").all(labId).map(r=>[String(r.scope_id)])]
 const linked=db.prepare('SELECT t.id,t.plan_id FROM tasks t JOIN team_task_nodes n ON n.task_id=t.id AND n.lab_id=t.lab_id WHERE t.lab_id=?').all(labId)
 const newBytes=entryBytes('lab',record.title,record.version,record.content,record.id)
 for(const task of linked){
  const ids=taskRuleProjectIds(db,{id:String(task.id),labId,planId:String(task.plan_id)})
  if(ids.length>1&&(record.scope==='lab'||ids.includes(record.scopeId)))projects.push(ids)
 }
 const combinations=new Set(projects.map(ids=>JSON.stringify([...ids].sort())))
 for(const ids of combinations)if(activeRuleBytes(db,labId,record.id,JSON.parse(ids))+newBytes>ruleBudget)fail('PAYLOAD_TOO_LARGE')
}

type Command=Exclude<keyof typeof workContextRoutes,'suggestLabWorkRule'>
export function runWorkContext(s:ChatService,name:Command,req:RequestFor<Command>) {
 // Lab rules are edited without a task, so they have their own two commands.
 if(name==='labWorkRules'||name==='saveLabWorkRule')
  return runLabWorkRule(s,name,req as RequestFor<'labWorkRules'|'saveLabWorkRule'>)
 if(name==='personalWorkRules'||name==='savePersonalWorkRule')
  return runPersonalWorkRule(s,name,req as RequestFor<'personalWorkRules'|'savePersonalWorkRule'>)
 const {kind,id}=req.params, c=s.c, actor=c.actor.id
 let scopes:WorkContext['scopes']=[], privateMemoryAllowed=false
 if(kind==='research'){
  const task=c.task(id), plan=s.db.prepare('SELECT owner_id FROM plans WHERE id=?').get(task.planId)
  const projectScopes=taskRuleProjectIds(s.db,task).map(projectId=>{
   const owner=projectId===task.planId?plan?.owner_id:s.db.prepare("SELECT created_by FROM team_task_nodes WHERE id=? AND lab_id=? AND kind='project'").get(projectId,c.labId)?.created_by
   return {scope:'project' as const,id:projectId,canPublish:owner===actor}
  })
  scopes=[{scope:'lab',id:c.labId,canPublish:isLabManager(s.db,c.actor)},...projectScopes]
 } else {
  const task=personalWork(s,id)
  if(task.summaryOnly)fail('FORBIDDEN')
  // A shared personal task is still a shared context. Never inject its owner's private memories.
  const row=s.db.prepare('SELECT owner_id FROM personal_work_tasks WHERE id=?').get(id)!
  privateMemoryAllowed=row.owner_id===actor && !s.db.prepare("SELECT 1 FROM personal_work_participants p JOIN chat_contacts c ON c.id=p.contact_id WHERE p.task_id=? AND c.owner_id!=? AND p.status IN ('invited','accepted')").get(id,actor)
 }
 const scopeFor=(scope:string,scopeId:string)=>scopes.find(x=>x.scope===scope&&x.id===scopeId)
 const visible=(r:WorkRule)=>{
  if(!scopeFor(r.scope,r.scopeId))return false
  if(r.suggestion&&!r.suggestion.published&&((r.authorId!==actor&&!scopeFor(r.scope,r.scopeId)?.canPublish)||!workRuleFeedbackCurrent(c,r)))return false
  // A memory always cites a task; a lab rule managed outside a task cites none.
  if(r.kind==='memory'){if(!r.sourceTaskId)return false;try{c.task(r.sourceTaskId)}catch{return false}}
  return true
 }
 const project=(r:WorkRule):WorkRule=>({...workRuleWithVisibleFeedback(c,r),allowedActions:r.status==='revoked'?[]:scopeFor(r.scope,r.scopeId)?.canPublish?['revise','confirm','revoke']:r.status==='candidate'&&r.authorId===actor?['revise','revoke']:[]})
 const get=(recordId:string)=>{
  const row=s.db.prepare('SELECT document FROM work_context_records WHERE id=? AND lab_id=?').get(recordId,c.labId)
  if(!row)fail('NOT_FOUND')
  const r=WorkRule.parse(JSON.parse(String(row.document)))
  if(!visible(r))fail('NOT_FOUND')
  return r
 }
 if(name==='workContext'){
  const records=scopes.flatMap(scope=>s.db.prepare('SELECT document FROM work_context_records WHERE lab_id=? AND scope=? AND scope_id=? ORDER BY id').all(c.labId,scope.scope,scope.id).map(row=>WorkRule.parse(JSON.parse(String(row.document))))).filter(r=>visible(r)&&(r.status!=='active'||workRuleEvidenceExists(s.db,r))).map(project)
  const personalRules=kind==='research'||privateMemoryAllowed?s.db.prepare('SELECT document FROM personal_work_rules WHERE member_id=? ORDER BY id').all(actor).map(row=>WorkRule.parse(JSON.parse(String(row.document)))).filter(r=>r.kind==='rule'&&r.status==='active'):[]
  return {data:{platform:PLATFORM_WORK_RULE,scopes,records,privateMemoryAllowed,personalRules}}
 }
 if(name==='workRuleHistory'){
  const recordId=(req.params as RequestFor<'workRuleHistory'>['params']).recordId
  get(recordId)
  return {data:s.db.prepare('SELECT document FROM work_context_revisions WHERE record_id=? ORDER BY version DESC').all(recordId)
    .map(row=>WorkRule.parse(JSON.parse(String(row.document)))).filter(visible).map(r=>({...workRuleWithVisibleFeedback(c,r),allowedActions:[]}))}
 }
 const b=(req as RequestFor<'saveWorkRule'>).body
 const old=b.recordId?get(b.recordId):null
 if(old&&(old.scope!==b.scope||old.kind!==b.kind))fail('VALIDATION_ERROR')
 const scope=scopes.find(x=>x.scope===b.scope&&(!old||old.scopeId===x.id))
 if(!scope || (b.kind==='memory'&&b.scope!=='project'))fail('FORBIDDEN')
 if(b.kind==='link')fail('VALIDATION_ERROR') // reusable methods use the lab publication/review route
 // Authorize before replay: revoked membership must not expose a saved response.
 const commandKey=req.headers['Idempotency-Key']!, digest=hash(JSON.stringify(b)), resource=kind+':'+id
 const cached=s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor,name,resource,commandKey)
 if(cached){
  if(cached.request_hash!==digest)fail('IDEMPOTENCY_CONFLICT')
  const record=WorkRule.parse(JSON.parse(String(cached.response_json)).data)
  get(record.id)
  if(!visible(record))fail('NOT_FOUND')
  return {data:workRuleWithVisibleFeedback(c,record)}
 }
 if(old){
  c.checkVersion(old.version,b.expectedVersion)
  if(old.status==='revoked')fail('INVALID_STATE')
  if(!project(old).allowedActions.includes(b.action==='save'?'revise':b.action))fail('FORBIDDEN')
  if(b.action==='confirm'&&!workRuleFeedbackCurrent(c,old))fail('FORBIDDEN')
 }else if(b.expectedVersion!==0||b.action!=='save')fail('VALIDATION_ERROR')
 if(old&&old.version>=100)fail('RATE_LIMITED')
 if(!old&&Number(s.db.prepare('SELECT count(*) n FROM work_context_records WHERE lab_id=? AND scope=? AND scope_id=?').get(c.labId,scope.scope,scope.id)!.n)>=40)fail('RATE_LIMITED')
 const now=new Date().toISOString()
 const value:WorkRule={...b,id:old?.id??randomUUID(),scopeId:scope.id,sourceTaskId:old?.sourceTaskId??id,
  authorId:actor,authorName:c.member(actor).displayName,status:b.action==='revoke'?'revoked':b.action==='confirm'?'active':scope.canPublish&&(!old?.suggestion||old.status==='active')?'active':'candidate',version:(old?.version??0)+1,updatedAt:now,allowedActions:[],suggestion:old?.suggestion}
 // Decision buttons cannot silently edit the proposed content.
 if(old&&b.action!=='save'){value.title=old.title;value.content=old.content}
 if(b.action==='confirm'&&value.suggestion)value.suggestion={...value.suggestion,published:true}
 const {recordId:_recordId,expectedVersion:_version,action:_action,...clean}=value as WorkRule & typeof b
 const record=WorkRule.parse(clean), document=JSON.stringify(record)
 assertRuleBudget(s.db,c.labId,record)
 s.db.prepare('INSERT INTO work_context_records VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document').run(record.id,c.labId,scope.scope,scope.id,document)
 s.db.prepare('INSERT INTO work_context_revisions VALUES(?,?,?)').run(record.id,record.version,document)
 const result={data:project(record)}
 s.db.prepare('INSERT INTO idempotency_results(actor_id,command,resource_id,key,request_hash,response_json,http_status,created_at) VALUES(?,?,?,?,?,?,?,?)').run(actor,name,resource,commandKey,digest,JSON.stringify(result),200,now)
 return result
}

/**
 * Lab rules live outside any task: members read them, the lab manager publishes
 * and confirms, everyone else stages a candidate. History stays immutable.
 */
function runLabWorkRule(s:ChatService,name:'labWorkRules'|'saveLabWorkRule',req:RequestFor<'labWorkRules'|'saveLabWorkRule'>){
 const c=s.c, actor=c.actor.id, canPublish=isLabManager(s.db,c.actor)
 // 组内链路由承接人提交、派发人批准；规则仍由负责人批准。
 const dispatched=new Set(s.db.prepare("SELECT id FROM tasks WHERE lab_id=? AND initiator_id=?").all(c.labId,actor).map(row=>String(row.id)))
 const leadOf=(taskId:string)=>String(s.db.prepare('SELECT lead_id FROM tasks WHERE id=?').get(taskId)?.lead_id??'')
 const approves=(r:WorkRule)=>canPublish||(r.kind==='link'&&!!r.sourceTaskId&&dispatched.has(r.sourceTaskId))
 // 粗判只说明这类身份是否可能动这份资产，条目级条件仍由来源任务与状态检查负责。
 const mayWrite=(kind:WorkRule['kind'],sourceTaskId:string|null)=>decisionFor('lab',kind,{member:true,manager:canPublish,initiator:sourceTaskId!==null&&dispatched.has(sourceTaskId),lead:sourceTaskId!==null&&leadOf(sourceTaskId)===actor},'write')!=='deny'
 const mayApprove=(kind:WorkRule['kind'],sourceTaskId:string|null)=>decisionFor('lab',kind,{member:true,manager:canPublish,initiator:sourceTaskId!==null&&dispatched.has(sourceTaskId)},'approve')!=='deny'
 // 写类动作要求「能写」或「能批」之一；批准类动作只要求「能批」。request 有落点（进候选等批准），不拒绝。
 const gate=(kind:WorkRule['kind'],sourceTaskId:string|null,action:'confirm'|'save'|'revise'|'revoke')=>{
  if(action==='confirm'){if(!mayApprove(kind,sourceTaskId))fail('FORBIDDEN');return}
  if(!mayWrite(kind,sourceTaskId)&&!mayApprove(kind,sourceTaskId))fail('FORBIDDEN')
 }
 const visible=(r:WorkRule,publisher:boolean)=>!r.suggestion||r.suggestion.published||
   (r.authorId===actor||publisher)&&workRuleFeedbackCurrent(c,r)
 const project=(r:WorkRule,publisher=approves(r)):WorkRule=>({...workRuleWithVisibleFeedback(c,r),allowedActions:r.status==='revoked'?[]:publisher?['revise','confirm','revoke']:r.status==='candidate'&&r.authorId===actor&&mayWrite(r.kind,r.sourceTaskId)?['revise','revoke']:[]})
 const get=(recordId:string)=>{
  const row=s.db.prepare("SELECT document FROM work_context_records WHERE id=? AND lab_id=? AND scope='lab'").get(recordId,c.labId)
  if(!row)fail('NOT_FOUND')
  const r=WorkRule.parse(JSON.parse(String(row.document)))
  if(r.scopeId!==c.labId||!visible(r,approves(r)))fail('NOT_FOUND')
  return r
 }
 if(name==='labWorkRules'){
  const records=s.db.prepare("SELECT document FROM work_context_records WHERE lab_id=? AND scope='lab' AND scope_id=? ORDER BY id")
    .all(c.labId,c.labId).map(row=>WorkRule.parse(JSON.parse(String(row.document)))).filter(r=>visible(r,approves(r))).map(r=>project(r))
  const allowed=c.visible('lab')
  const scoped=s.db.prepare(`SELECT r.document,p.owner_id FROM work_context_records r JOIN plans p ON p.id=r.scope_id
    JOIN (SELECT t.id ${allowed.sql} AND acl.access='full') a ON a.id=json_extract(r.document,'$.sourceTaskId')
    WHERE r.lab_id=? AND r.scope='project' AND json_extract(r.document,'$.suggestion') IS NOT NULL ORDER BY r.id LIMIT 60`).all(...allowed.values,c.labId)
  for(const row of scoped){
   const rule=WorkRule.parse(JSON.parse(String(row.document))),publisher=row.owner_id===actor
   if(visible(rule,publisher))records.push(project(rule,publisher))
  }
  return {data:{platform:PLATFORM_WORK_RULE,canPublish,records}}
 }
 const b=(req as RequestFor<'saveLabWorkRule'>).body
 // Authorize before replay: a revoked membership must not read a saved response.
 const commandKey=req.headers['Idempotency-Key']!, digest=hash(JSON.stringify(b)), resource='lab'
 const cached=s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor,name,resource,commandKey)
 if(cached){
  if(cached.request_hash!==digest)fail('IDEMPOTENCY_CONFLICT')
  const record=WorkRule.parse(JSON.parse(String(cached.response_json)).data)
  get(record.id)
  if(!visible(record,approves(record)))fail('NOT_FOUND')
  return {data:workRuleWithVisibleFeedback(c,record)}
 }
 const old=b.recordId?get(b.recordId):null
 if(old&&old.kind!==b.kind)fail('VALIDATION_ERROR')
 if(old){
  c.checkVersion(old.version,b.expectedVersion)
  if(old.status==='revoked')fail('INVALID_STATE')
  if(!project(old).allowedActions.includes(b.action==='save'?'revise':b.action))fail('FORBIDDEN')
  if(b.action==='confirm'&&!workRuleFeedbackCurrent(c,old))fail('FORBIDDEN')
 }else if(b.expectedVersion!==0||b.action!=='save')fail('VALIDATION_ERROR')
 if(old&&old.version>=100)fail('RATE_LIMITED')
 if(!old&&Number(s.db.prepare("SELECT count(*) n FROM work_context_records WHERE lab_id=? AND scope='lab' AND scope_id=?").get(c.labId,c.labId)!.n)>=40)fail('RATE_LIMITED')
 // 只有提交人能绑定来源任务：链路必须以自己承接的任务为依据。
 if(b.kind==='link'&&!old&&!b.sourceTaskId)fail('VALIDATION_ERROR')
 if(old&&b.sourceTaskId&&b.sourceTaskId!==old.sourceTaskId)fail('VALIDATION_ERROR')
 if(b.action==='save'&&b.sourceTaskId&&(!old||b.sourceTaskId!==old.sourceTaskId)){
  const source=c.task(b.sourceTaskId)
  if(source.leadId!==actor)fail('FORBIDDEN')
  if(b.kind==='link'&&source.status!=='completed')fail('INVALID_STATE')
 }
 // 粗判：批准类动作要求能批，写类动作要求能写或能批。放在形状与来源任务检查之后，
 // 让缺字段、字段冲突这类请求仍按 VALIDATION_ERROR 返回，不被身份判定抢先变成 FORBIDDEN。
 gate(b.kind,old?.sourceTaskId??b.sourceTaskId??null,b.action)
 const now=new Date().toISOString()
 const value:WorkRule={...b,id:old?.id??randomUUID(),scopeId:c.labId,sourceTaskId:b.sourceTaskId??old?.sourceTaskId??null,
  authorId:actor,authorName:c.member(actor).displayName,status:b.action==='revoke'?'revoked':b.action==='confirm'?'active':canPublish&&(!old?.suggestion||old.status==='active')?'active':'candidate',version:(old?.version??0)+1,updatedAt:now,allowedActions:[],suggestion:old?.suggestion}
 // 变更动作只改状态：标题、正文、类型与来源任务都保持原样。
 if(old&&b.action!=='save'){value.title=old.title;value.content=old.content;value.kind=old.kind;value.sourceTaskId=old.sourceTaskId}
 if(b.action==='confirm'&&value.suggestion)value.suggestion={...value.suggestion,published:true}
 const {recordId:_recordId,expectedVersion:_version,action:_action,...clean}=value as WorkRule & typeof b
 const record=WorkRule.parse(clean), document=JSON.stringify(record)
 assertRuleBudget(s.db,c.labId,record)
 s.db.prepare('INSERT INTO work_context_records VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document').run(record.id,c.labId,'lab',c.labId,document)
 s.db.prepare('INSERT INTO work_context_revisions VALUES(?,?,?)').run(record.id,record.version,document)
 const result={data:project(record)}
 s.db.prepare('INSERT INTO idempotency_results(actor_id,command,resource_id,key,request_hash,response_json,http_status,created_at) VALUES(?,?,?,?,?,?,?,?)').run(actor,name,resource,commandKey,digest,JSON.stringify(result),200,now)
 return result
}

/**
 * 个人层规则：只属于本人，由本人自己批准，不经负责人。
 * 与课题组规则同形、同预算，但存在独立表里，课题组查询读不到。
 */
function runPersonalWorkRule(s:ChatService,name:'personalWorkRules'|'savePersonalWorkRule',req:RequestFor<'personalWorkRules'|'savePersonalWorkRule'>){
 const c=s.c, actor=c.actor.id
 const project=(r:WorkRule):WorkRule=>({...r,allowedActions:r.status==='revoked'?[]:['revise','confirm','revoke']})
 // 私有资产的归属判定走统一入口：别人问到同一条规则时按不存在处理，不暴露存在性。
 const get=(recordId:string)=>{
  const row=s.db.prepare('SELECT member_id, document FROM personal_work_rules WHERE id=?').get(recordId)
  if(!row)fail('NOT_FOUND')
  assertAllowed('personal','rule',{owner:String(row.member_id)===actor},'write')
  return project(WorkRule.parse(JSON.parse(String(row.document))))
 }
 if(name==='personalWorkRules')
  return {data:{platform:PLATFORM_WORK_RULE,canPublish:true,records:s.db.prepare('SELECT document FROM personal_work_rules WHERE member_id=? ORDER BY id').all(actor).map(row=>WorkRule.parse(JSON.parse(String(row.document)))).map(project)}}
 const b=(req as RequestFor<'savePersonalWorkRule'>).body
 const commandKey=req.headers['Idempotency-Key']!, digest=hash(JSON.stringify(b)), resource='personal'
 const cached=s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(actor,name,resource,commandKey)
 if(cached){if(cached.request_hash!==digest)fail('IDEMPOTENCY_CONFLICT');const response=JSON.parse(String(cached.response_json));get(response.data.id);return response}
 const old=b.recordId?get(b.recordId):null
 if(old){
  c.checkVersion(old.version,b.expectedVersion)
  if(old.status==='revoked')fail('INVALID_STATE')
 }else if(b.expectedVersion!==0||b.action!=='save')fail('VALIDATION_ERROR')
 if(old&&old.version>=100)fail('RATE_LIMITED')
 if(!old&&Number(s.db.prepare('SELECT count(*) n FROM personal_work_rules WHERE member_id=?').get(actor)!.n)>=40)fail('RATE_LIMITED')
 const now=new Date().toISOString()
 const value:WorkRule={...b,scope:'personal',id:old?.id??randomUUID(),scopeId:actor,sourceTaskId:null,
  authorId:actor,authorName:c.member(actor).displayName,status:b.action==='revoke'?'revoked':'active',version:(old?.version??0)+1,updatedAt:now,allowedActions:[]}
 if(old&&b.action!=='save'){value.title=old.title;value.content=old.content;value.kind=old.kind}
 const {recordId:_recordId,expectedVersion:_version,action:_action,...clean}=value as WorkRule & typeof b
 const record=WorkRule.parse(clean), document=JSON.stringify(record)
 if(record.kind==='rule'&&record.status==='active'&&activePersonalRuleBytes(s.db,actor,record.id)+entryBytes('personal',record.title,record.version,record.content,record.id)>ruleBudget)fail('PAYLOAD_TOO_LARGE')
 s.db.prepare('INSERT INTO personal_work_rules VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document').run(record.id,actor,document)
 s.db.prepare('INSERT INTO personal_work_rule_revisions VALUES(?,?,?)').run(record.id,record.version,document)
 const personalResult={data:project(record)}
 s.db.prepare('INSERT INTO idempotency_results(actor_id,command,resource_id,key,request_hash,response_json,http_status,created_at) VALUES(?,?,?,?,?,?,?,?)').run(actor,name,resource,commandKey,digest,JSON.stringify(personalResult),200,now)
 return personalResult
}
