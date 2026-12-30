import { createHash,randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join,posix } from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import { ResearchFileVersion,TaskWorkingFile,taskWorkingFileLimit,type RequestFor } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { fail } from './errors.js'
import { ResearchLibraryService } from './research-library.js'
import { personalWork } from './workspace.js'

type FileCommand='taskWorkingFiles'|'taskWorkingFileContent'|'saveTaskWorkingFile'
const digest=(content:Buffer|string)=>createHash('sha256').update(content).digest('hex')

function mayEdit(s:ChatService,kind:'research'|'personal',id:string) {
  if(kind==='research'){
    const task=s.c.task(id)
    if(task.status==='cancelled')fail('NOT_FOUND')
    return task.status!=='completed'&&(task.initiatorId===s.c.actor.id||s.c.teamCoordination.canContribute(task))
  }
  const task=personalWork(s,id)
  if(task.summaryOnly||task.status==='proposed'||task.status==='cancelled')fail('NOT_FOUND')
  if(task.expandedTeamTaskId){
    const owner=s.db.prepare('SELECT owner_id FROM personal_work_tasks WHERE id=?').get(id)?.owner_id
    if(owner!==s.c.actor.id)fail('NOT_FOUND')
    return false
  }
  return task.status!=='completed'
}

function fileName(raw:string) {
  const name=raw.normalize('NFC').replace(/\\/g,'/')
  const parts=name.split('/')
  if(parts.length>4||parts.some(part=>!part||part.length>200||part.startsWith('.')||/[<>:"|?*\u0000-\u001f]|[. ]$/.test(part)||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))||
      /^(?:execution-|delivery-|revision-|method-|shared-version-)/i.test(parts[0]!))
    fail('VALIDATION_ERROR')
  return name
}
function conflictName(name:string,id:string) {
  const extension=posix.extname(name),suffix=`（冲突 ${id.slice(0,8)}）${extension.slice(0,30)}`
  const parent=posix.dirname(name),directory=parent.length+suffix.length+1<220?parent:'.'
  const base=posix.basename(name,extension).slice(0,Math.min(200-suffix.length,220-suffix.length-(directory==='.'?0:directory.length+1)))
  return posix.join(directory,base+suffix)
}
const fileRows=`SELECT n.name,n.conflict_of,f.id,v.document,v.blob_key FROM task_working_file_names n
  JOIN research_collections c ON c.id=n.collection_id AND c.status='available'
  JOIN research_files f ON f.id=n.file_id AND f.status='available' JOIN research_file_versions v ON v.file_id=f.id`
function project(row:Record<string,SQLOutputValue>) {
  const v=ResearchFileVersion.parse(JSON.parse(String(row.document)))
  return TaskWorkingFile.parse({id:row.id,name:row.name,conflictOf:row.conflict_of,
    version:v.version,sha256:v.sha256,byteLength:v.byteLength,updatedAt:v.createdAt})
}
export function runTaskWorkingFiles(s:ChatService,name:FileCommand,input:RequestFor<FileCommand>) {
  if(!s.c.taskExecutionV1)fail('NOT_IMPLEMENTED')
  const {id,kind}=input.params,canWrite=mayEdit(s,kind,id)
  let collection=s.db.prepare('SELECT collection_id FROM task_working_collections WHERE kind=? AND task_id=?').get(kind,id)?.collection_id as string|undefined
  if(name==='taskWorkingFiles'){
    const files=collection?s.db.prepare(`${fileRows} AND v.version=f.version WHERE n.collection_id=? ORDER BY n.name_key LIMIT 200`)
      .all(collection).map(project):[]
    return {data:{files,canWrite}}
  }
  if(name==='taskWorkingFileContent'){
    const request=input as RequestFor<'taskWorkingFileContent'>
    const row=collection&&s.db.prepare(`${fileRows} AND v.version=? WHERE n.collection_id=? AND f.id=?`)
      .get(Number(request.query.version),collection,request.params.fileId)
    if(!row)fail('NOT_FOUND')
    const file=project(row)
    const bytes=readFileSync(join(s.config.blobRoot,String(row.blob_key)))
    if(bytes.length!==file.byteLength||digest(bytes)!==file.sha256)fail('SERVICE_UNAVAILABLE')
    return {data:{file,contentBase64:bytes.toString('base64')}}
  }
  if(!canWrite)fail('FORBIDDEN')
  const request=input as RequestFor<'saveTaskWorkingFile'>,b=request.body,key=request.headers['Idempotency-Key']
  if(!key)fail('VALIDATION_ERROR')
  const filename=fileName(b.name), content=Buffer.from(b.contentBase64,'base64'), fingerprint=digest(JSON.stringify(b))
  if(!content.length||content.length>taskWorkingFileLimit||content.toString('base64')!==b.contentBase64)fail('VALIDATION_ERROR')
  const resource=kind+':'+id
  const replay=s.db.prepare(`SELECT request_hash,response_json FROM idempotency_results
    WHERE actor_id=? AND command=? AND resource_id=? AND key=?`).get(s.c.actor.id,name,resource,key)
  if(replay){
    if(replay.request_hash!==fingerprint)fail('IDEMPOTENCY_CONFLICT')
    return JSON.parse(String(replay.response_json))
  }
  const timestamp=new Date(s.clock()).toISOString()
  if(!collection){
    collection=randomUUID()
    s.db.prepare("INSERT INTO research_collections VALUES (?,?,?,?,?,'task_scoped',?,1,'available',?,?)")
      .run(collection,s.c.actor.id,s.c.actor.labId,'任务工作文件','',JSON.stringify([id]),timestamp,timestamp)
    s.db.prepare('INSERT INTO task_working_collections VALUES (?,?,?)').run(kind,id,collection)
  }
  const normalized=filename.toLowerCase()
  const current=s.db.prepare(`${fileRows} AND v.version=f.version WHERE n.collection_id=? AND n.name_key=?`).get(collection,normalized)
  const head=current?project(current):null
  let file=head
  if(!head||head.sha256!==digest(content)){
    const follows=!!head&&head.id===b.base?.id&&head.version===b.base.version
    if(b.base&&!head)fail('VERSION_CONFLICT')
    if(!follows&&Number(s.db.prepare('SELECT count(*) n FROM task_working_file_names WHERE collection_id=?').get(collection)!.n)>=200)
      fail('RATE_LIMITED')
    const fileId=follows?head.id:randomUUID()
    const newName=follows?head.name:head?conflictName(filename,fileId):filename
    const conflictOf=follows?head.conflictOf:head?.id??null
    const library=new ResearchLibraryService(s.db,s.c.actor,s.config.blobRoot)
    try{
      const saved=library.saveWorkingVersion(collection,fileId,follows?head.version+1:1,posix.basename(newName),content)
      if(!follows)s.db.prepare('INSERT INTO task_working_file_names VALUES (?,?,?,?,?)')
        .run(collection,newName.toLowerCase(),newName,fileId,conflictOf)
      file=TaskWorkingFile.parse({id:fileId,name:newName,version:saved.version,sha256:saved.sha256,
        byteLength:saved.byteLength,updatedAt:saved.createdAt,conflictOf})
    }finally{s.c.createdBlobs.push(...library.createdBlobs)}
  }
  const result={data:{file,head:head&&file?.id!==head.id?head:file}}
  s.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
    .run(s.c.actor.id,name,resource,key,fingerprint,JSON.stringify(result),200,timestamp)
  return result
}
