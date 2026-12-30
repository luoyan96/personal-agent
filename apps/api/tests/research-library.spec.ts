import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import { provisionTestAccounts } from '../src/auth.js'
import { createServer } from '../src/server.js'
import { syntheticPdf } from '../src/agent-file-smoke.js'
import { AssistantGreetingWorker, authorizeProactiveDelivery, welcomeAssistantOwner } from '../src/assistant-greetings.js'
import { nextResearchContinuation } from '../src/assistant-research-continuation.js'
import { AndroidPushWorker } from '../src/android-push-worker.js'
import type { AndroidPushSend } from '../src/android-push-provider.js'
import { ChatService } from '../src/chat.js'
import { ChatWorker } from '../src/chat-worker.js'
import { serviceFor, type ModelCall } from '../src/execution-worker.js'
import { backup, restore } from '../src/recovery.js'
import * as agentFiles from '../src/agent-files.js'

const cleanup:(()=>unknown|Promise<unknown>)[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const fn of cleanup.splice(0).reverse())await fn()})
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
async function setup(){
  const dir=mkdtempSync(join(tmpdir(),'research-library-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}))
  const credential=join(dir,'fixture-model.key')
  writeFileSync(credential,randomBytes(32).toString('hex'),{mode:0o600})
  const config=readConfig({NODE_ENV:'test',DATABASE_PATH:join(dir,'db.sqlite'),BLOB_ROOT:join(dir,'blobs'),APP_ORIGIN:'http://127.0.0.1:4497',B3_AI_ENABLED:'1',LAB_CREDENTIAL_KEY_FILE:credential,
    ANDROID_FCM_CREDENTIALS_FILE:join(dir,'synthetic-fcm.json')})
  mkdirSync(config.blobRoot)
  const db=openDatabase(config.databasePath,true);cleanup.push(()=>db.close());migrate(db);seed(db,'test')
  const accounts=['A','B','C'].map(letter=>({memberId:`member_${letter}`,username:`library_${letter}`,password:randomBytes(24).toString('hex')}))
  await provisionTestAccounts(db,'test',accounts)
  let app=createServer(config),url=await app.listen({host:'127.0.0.1',port:0});cleanup.push(()=>{app.server.closeAllConnections();return app.close()})
  const clients:{cookie:string;csrf:string}[]=[]
  const call=async(name:RouteName,body:unknown=null,params:Record<string,string>={},actor=0,query='',key=randomUUID(),large=true)=>{
    const route=routes[name],response=await fetch(url+route.path.replace(/\{(\w+)\}/g,(_,k:string)=>params[k]!)+query,{method:route.method,headers:{origin:config.origin,'content-type':'application/json','idempotency-key':key,...(large?{'x-acceptcat-originals':'chunked-v1'}:{}),...(clients[actor]?{cookie:clients[actor].cookie,'x-csrf-token':clients[actor].csrf}:{})},...(route.method==='GET'?{}:{body:JSON.stringify(body)})})
    const bytes=Buffer.from(await response.arrayBuffer()),text=bytes.toString(),value=name==='researchFileContent'&&response.ok?null:JSON.parse(text)
    if(response.ok&&value)route.response.parse(value)
    return {status:response.status,value,text,bytes,cookie:response.headers.get('set-cookie')?.split(';')[0]??'',headers:response.headers}
  }
  const ok=async(name:RouteName,body:unknown=null,params:Record<string,string>={},actor=0,query='',key=randomUUID())=>{const result=await call(name,body,params,actor,query,key);expect(result.status,result.text).toBeLessThan(300);return result.value.data}
  for(let actor=0;actor<accounts.length;actor++){
    const account=accounts[actor]!,login=await call('login',{username:account.username,password:account.password},{},actor);expect(login.status).toBe(200)
    clients[actor]={cookie:login.cookie,csrf:''};clients[actor]!.csrf=(await ok('session',null,{},actor)).csrfToken
  }
  const create=(name='Synthetic collection',scope='owner_private',taskIds:string[]=[],actor=0)=>ok('createResearchCollection',{name,description:'Synthetic metadata only',scope,taskIds},{},actor)
  const collection=async(id:string,actor=0)=>(await ok('researchCollections',null,{},actor)).find((c:{id:string})=>c.id===id)
  const upload=async(id:string,text='Synthetic SECRET_MARKER source evidence',filename='source.txt',mediaType='text/plain',actor=0,extra:Record<string,unknown>={})=>{
    const c=await collection(id,actor);return ok('importResearchFile',{expectedCollectionVersion:c.version,filename,mediaType,contentBase64:Buffer.from(text).toString('base64'),...extra},{id},actor)
  }
  const own=async(actor=0)=>(await ok('personalConversation',{}, {},actor)).agent.id
  return {dir,db,config,clients,call,ok,create,collection,upload,own,streamOriginal:(id:string)=>fetch(url+`/api/v1/research-library/files/${id}/content`,{headers:{cookie:clients[0]!.cookie}}),restart:async()=>{await app.close();app=createServer(config);url=await app.listen({host:'127.0.0.1',port:0})}}
}

describe('literature continuation from real library imports', () => {
  it.each(['send','withdraw during composition','unbind before transport','close during composition'] as const)(
    'handles a bound paper when the owner chooses to %s', async outcome => {
      vi.useFakeTimers({toFake:['Date']})
      cleanup.push(()=>vi.useRealTimers())
      vi.setSystemTime(new Date('2026-11-11T22:00:00Z'))
      const s=await setup()
      const personal=await s.ok('personalConversation',{})
      const id=personal.conversation.id as string, assistantId=personal.agent.id as string
      const chat=new ChatService(serviceFor(s.db,'member_A',s.config).c,s.config)
      welcomeAssistantOwner(chat,id,assistantId,'UTC')
      const subject='相位对照第二张图'
      const original=`${subject}（phase contrast microscopy）先别上组会，因为样本量才 4 例。`
      const source=await s.ok('sendChatMessage',{text:original},{id})
      const turnCount=s.db.prepare('SELECT count(*) count FROM chat_turns').get()!.count
      const decisionId=randomUUID()
      s.db.prepare(`INSERT INTO assistant_relationship_memories
        (id,owner_id,assistant_id,conversation_id,message_id,kind,subject,text,status,proactive,version,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,'open_thread',?,?,'active',0,1,?,?,?)`)
        .run(decisionId,'member_A',assistantId,id,source.message.id,subject,original,new Date().toISOString(),new Date().toISOString(),'2027-01-01T00:00:00.000Z')
      await s.ok('createPersonalModel',{name:'Synthetic curator account model',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey:'synthetic-library-model-entry'})
      const collection=await s.create()
      vi.setSystemTime(new Date('2026-11-12T07:15:00Z'))
      const paperTitle='Robust Phase Contrast Microscopy with Stratified Sampling'
      const ingest=(title:string,doi:string)=>s.upload(collection.id,'SYNTHETIC_UNEXPOSED_PAPER_CONTENT',`${randomUUID()}.txt`,'text/plain',0,
        {metadata:{title,doi,authors:['Synthetic Author']}})
      const file=await ingest(paperTitle,'10.0000/phase.test')
      vi.setSystemTime(new Date('2026-11-12T07:20:00Z'))
      await ingest('Small Sample Analysis of Workshop Attendance','10.0000/workshop.test')
      vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
      const next=()=>nextResearchContinuation(chat,chat.conversation(id),assistantId,1,Date.now())
      expect(next()).toBeUndefined()
      await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[collection.id]},{id:assistantId})
      if(outcome==='unbind before transport') await s.ok('bindAndroidPushDevice',{
        installationId:randomUUID(),generation:1,registrationToken:`synthetic:${randomUUID()}`,provider:'fcm',
      })
      expect(next()).toMatchObject({evidence:{kind:'library',quote:paperTitle},source_message_id:source.message.id})
      let finish!: (result: Awaited<ReturnType<ModelCall>>) => void
      const call=vi.fn<ModelCall>(()=>new Promise(resolve=>{finish=resolve}))
      const worker=new AssistantGreetingWorker(s.db,s.config,call)
      const pending=worker.tick()
      expect(call).toHaveBeenCalledTimes(1)
      const prompt=call.mock.calls[0]![0].prompt
      expect(JSON.parse(prompt)).toMatchObject({researchDecision:{subject,quote:original},evidence:{kind:'library',quote:paperTitle}})
      expect(prompt).not.toContain('SYNTHETIC_UNEXPOSED_PAPER_CONTENT')
      if(outcome==='withdraw during composition') await s.ok('withdrawResearchFile',{expectedVersion:file.version},{id:file.id})
      if(outcome==='close during composition') await s.ok('sendChatMessage',{text:`${subject}这件事已经处理完了，不用再跟进。`},{id})
      finish({text:`还记得${subject}因为样本量暂缓吗？新题录提到 Stratified Sampling，值得顺着这个思路再看一下吗？`,failure:null,inputTokens:1,outputTokens:1,elapsedMs:1})
      expect(await pending).toBe(true)
      expect(s.db.prepare('SELECT count(*) count FROM chat_turns').get()!.count).toBe(turnCount)
      const deliveries=s.db.prepare("SELECT message_id FROM assistant_proactive_deliveries WHERE context_key LIKE 'research-decision:%'").all()
      if(outcome==='withdraw during composition'||outcome==='close during composition') {
        expect(deliveries).toHaveLength(0)
        return
      }
      expect(deliveries).toHaveLength(1)
      const message=chat.projectedMessage(String(deliveries[0]!.message_id))
      expect(message.text).toContain('https://doi.org/10.0000/phase.test')
      expect(message.text).not.toContain(paperTitle)
      expect(()=>authorizeProactiveDelivery(chat,message)).not.toThrow()
      expect(next()).toBeUndefined() // A newly imported unrelated paper cannot replace the already considered one.
      if(outcome==='unbind before transport') {
        let allowSend!: (send:AndroidPushSend)=>void
        const authorize=vi.fn(()=>new Promise<AndroidPushSend>(resolve=>{allowSend=resolve}))
        const send=vi.fn<AndroidPushSend>(async()=>({outcome:'accepted'}))
        const push = new AndroidPushWorker(s.db,s.config,{fcm:{authorize}}).tick()
        expect(authorize).toHaveBeenCalledOnce()
        await s.ok('bindAgentResearchCollections',{expectedVersion:2,collectionIds:[]},{id:assistantId})
        expect(()=>authorizeProactiveDelivery(chat,message)).toThrow('FORBIDDEN')
        allowSend(send)
        expect(await push).toBe(true)
        expect(send).not.toHaveBeenCalled()
        expect(s.db.prepare('SELECT status FROM android_assistant_push_jobs WHERE message_id=?').get(message.id)?.status).toBe('discarded')
      }
    })
})

describe('research library actual HTTP, SQLite and original storage',{timeout:30000},()=>{
  it('gives the own assistant the selected eighth page and authorized conversation memory without persisting raw page excerpts as messages', async () => {
    const s = await setup()
    const person = await s.ok('personalConversation', {})
    const id = person.conversation.id as string
    const assistantId = person.agent.id as string
    const priorText = '相位对照第二张图先别上组会，因为样本量才 4 例。'
    const earlier = await s.ok('sendChatMessage', { text: priorText }, { id })
    const now = new Date().toISOString()
    s.db.prepare(`INSERT INTO assistant_relationship_memories
      (id,owner_id,assistant_id,conversation_id,message_id,kind,subject,text,status,proactive,version,created_at,updated_at,expires_at)
      VALUES (?,?,?,?,?,'open_thread',?,?,'active',0,1,?,?,?)`)
      .run(randomUUID(), 'member_A', assistantId, id, earlier.message.id, '相位对照第二张图', priorText, now, now, new Date(Date.now() + 86_400_000).toISOString())
    await s.ok('createPersonalModel', { name:'Synthetic page context model',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey:'synthetic-page-context-key' })
    const collection = await s.create()
    const lines = Array.from({ length: 8 }, (_, index) => index === 7 ? 'PAGE_EIGHT_REAL_CONTENT' : `OTHER_PAGE_SAMPLE_${index + 1}`)
    const file = await s.ok('importResearchFile', {
      expectedCollectionVersion: collection.version,
      filename: 'eight-pages.pdf',
      mediaType: 'application/pdf',
      contentBase64: syntheticPdf(lines).toString('base64'),
    }, { id: collection.id })
    const text = '相位对照第二张图当时为什么没上组会？这份资料第 8 页讲什么？'
    const pageContext = {
      label: '共享原件 · eight-pages.pdf',
      reference: { kind: 'research_file', id: file.id, version: file.version },
      evidence: [{ label: '合成页面信息', text: 'TURN_ONLY_FRAGMENT' }],
    }
    const other = await s.ok('personalConversation', {}, {}, 1)
    expect((await s.call('agentChatMessage', { text, pageContext }, { id: other.conversation.id }, 1)).status).toBe(404)
    const sent = await s.ok('agentChatMessage', { text, pageContext }, { id })
    expect(sent.message.text).toBe(text)
    const pageReply = '先保留对照图，等补足样本再判断。'
    const model = vi.fn<ModelCall>(async () => ({text:pageReply,failure:null,inputTokens:120,outputTokens:20,elapsedMs:5}))
    const worker = new ChatWorker(s.db, s.config, model)
    expect(await worker.tick()).toBe(true)
    expect(model).toHaveBeenCalledOnce()
    const { prompt } = model.mock.calls[0]![0]
    expect(prompt).toContain('PAGE_EIGHT_REAL_CONTENT')
    expect(prompt).toContain('第 8 页')
    expect(prompt).not.toContain('OTHER_PAGE_SAMPLE')
    expect(prompt).toContain('TURN_ONLY_FRAGMENT')
    expect(JSON.parse(prompt).relationshipMemories).toEqual(expect.arrayContaining([expect.objectContaining({ text: priorText })]))
    expect(JSON.parse(prompt).messages.flat()).toContain(priorText)
    expect((await s.ok('chatTurn', null, { id: sent.turn.id })).status).toBe('succeeded')
    const stored = s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!
    expect(String(stored.request_json)).not.toContain('TURN_ONLY_FRAGMENT')
    expect(s.db.prepare("SELECT 1 FROM chat_messages WHERE document LIKE '%TURN_ONLY_FRAGMENT%'").get()).toBeUndefined()

    const question = '你能新建一个写论文的工作区吗'
    const directReply = '我不能从聊天里新建写作工作区。我可以先帮你列个论文提纲。'
    model.mockResolvedValueOnce({ text: directReply, failure: null, inputTokens: 120, outputTokens: 20, elapsedMs: 5 })
    const direct = await s.ok('agentChatMessage', { text: question }, { id })
    expect(await worker.tick()).toBe(true)
    const fromPage = await s.ok('agentChatMessage', { text: question, pageContext: { label: '任务', evidence: [] } }, { id })
    expect(await worker.tick()).toBe(true)
    const directInput = model.mock.calls[1]![0]
    const pageInput = model.mock.calls[2]![0]
    for (const input of [directInput, pageInput]) {
      expect(input.system).toContain('Speak in the first person as requestedAgent')
      expect(input.system).toContain('Answer capability questions directly and briefly')
      expect(JSON.parse(input.prompt).messages.flat()).toContain(pageReply)
    }
    expect(JSON.parse(pageInput.prompt).requestedAgent).toEqual(JSON.parse(directInput.prompt).requestedAgent)
    expect(JSON.parse(pageInput.prompt).messages.flat()).toContain(directReply)
    expect(JSON.parse(pageInput.prompt).projectEntrySources.currentMessageIds).toEqual([fromPage.message.id])
    expect(s.db.prepare('SELECT 1 FROM assistant_projects').get()).toBeUndefined()
    for (const turnId of [direct.turn.id, fromPage.turn.id]) {
      expect(await s.ok('chatTurn', null, { id: turnId })).toMatchObject({
        status: 'succeeded', conversationId: id, agentContactId: assistantId, allowedActions: [],
      })
    }
  })

  it('fences a running page project when the selected library file is withdrawn', async () => {
    const s = await setup(), own = await s.ok('personalConversation', {})
    await s.ok('createPersonalModel', { name: 'Synthetic revocation model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic-revocation-key' })
    const collection = await s.create(), file = await s.upload(collection.id)
    const text = '这份资料的核对交给你持续推进，结果整理好给我。'
    const pageContext = { label: '资料', reference: { kind: 'research_file', id: file.id, version: file.version }, evidence: [{ label: '临时摘录', text: 'ONE_TURN_ONLY_REVOKED_TEXT' }] }
    const sent = await s.ok('agentChatMessage', { text, pageContext }, { id: own.conversation.id })
    let onStart!: () => void, finish!: (result: Awaited<ReturnType<ModelCall>>) => void
    const started = new Promise<void>(resolve => { onStart = resolve })
    const result = new Promise<Awaited<ReturnType<ModelCall>>>(resolve => { finish = resolve })
    const work = new ChatWorker(s.db, s.config, async input => {
      expect(input.prompt).toContain('ONE_TURN_ONLY_REVOKED_TEXT')
      onStart()
      return result
    }).tick()
    await started
    await s.ok('withdrawResearchFile', { expectedVersion: file.version }, { id: file.id })
    finish({ text: JSON.stringify({ kind: 'project', project: {
      title: '核对资料', goal: '整理核对结论', authorizationEvidence: text, timeZone: 'Asia/Shanghai', dueAt: null,
      commitments: [{ title: '整理核对结论', contactId: null, kind: 'agent', instructions: '明确待核对事项', acceptanceCriteria: '列明事实与缺口', dueAt: null }],
    } }), failure: null, inputTokens: 100, outputTokens: 100, elapsedMs: 10 })
    expect(await work).toBe(true)
    expect(await s.ok('chatTurn', null, { id: sent.turn.id })).toMatchObject({ status: 'cancelled', failure: 'AUTHORITY_CHANGED', outputMessageId: null })
    expect(s.db.prepare('SELECT 1 FROM assistant_projects').get()).toBeUndefined()
    expect(String(s.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(sent.turn.id)!.request_json)).not.toContain('ONE_TURN_ONLY_REVOKED_TEXT')
  })

  it('keeps private collections and originals invisible before search/page and across accounts, restart and idempotent replay',async()=>{
    const s=await setup(),c=await s.create(),f=await s.upload(c.id),key=randomUUID()
    expect((await s.ok('researchCollections',null,{},1)).length).toBe(0)
    expect(await s.ok('researchLibrarySearch',null,{},1,'?q=SECRET_MARKER&limit=1')).toEqual([])
    for(const name of ['researchFile','researchFileContent','researchFiles'] as const)expect((await s.call(name,null,{id:name==='researchFiles'?c.id:f.id},1)).status).toBe(404)
    expect((await s.call('researchLibrarySearch',null,{},1,`?q=SECRET_MARKER&collectionId=${c.id}`)).status).toBe(404)
    const created=await s.ok('createResearchCollection',{name:'Replay only once'},{},0,'',key)
    expect((await s.ok('createResearchCollection',{name:'Replay only once'},{},0,'',key)).id).toBe(created.id)
    await s.restart()
    expect((await s.ok('researchFile',null,{id:f.id})).preview[0].text).toContain('SECRET_MARKER')
    const original=await s.call('researchFileContent',null,{id:f.id});expect(original.status).toBe(200);expect(sha(original.bytes)).toBe(f.sha256)
    expect(original.headers.get('content-disposition')).toContain('attachment;');expect(original.headers.get('cache-control')).toBe('no-store')
    expect((await s.call('createResearchCollection',{name:'Changed input'},{},0,'',key)).status).toBe(409)
    expect(s.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
  it('saves immutable revisions, fences older citations and verifies SHA on original download',async()=>{
    const s=await setup(),c=await s.create(),f=await s.upload(c.id),agent=await s.own()
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent})
    const context=await s.ok('agentResearchContext',{query:'SECRET_MARKER'},{id:agent})
    expect(context.excerpts[0].citation).toMatchObject({sourceId:f.id,version:1,sha256:f.sha256,pageNumber:1,start:0})
    expect((await s.ok('validateResearchCitations',context.snapshot,{id:agent})).valid).toBe(true)
    const citation=context.excerpts[0].citation,excerptQuery=`?version=1&pageNumber=1&start=${citation.start}&end=${citation.end}`
    expect((await s.ok('researchFileExcerpt',null,{id:f.id},0,excerptQuery)).text).toBe(context.excerpts[0].text)
    expect((await s.call('researchFileExcerpt',null,{id:f.id},1,excerptQuery)).status).toBe(404)
    expect((await s.call('researchFileExcerpt',null,{id:f.id},0,'?version=1&pageNumber=1&start=0&end=2001')).status).toBe(400)
    expect((await s.call('researchFileExcerpt',null,{id:f.id},0,'?version=1&pageNumber=200&start=0&end=1')).status).toBe(422)
    const revised=await s.upload(c.id,'REVISED_MARKER current text','v2.md','text/markdown',0,{fileId:f.id,expectedVersion:1})
    expect(revised.version).toBe(2);expect((await s.ok('researchFile',null,{id:f.id})).versions.map((v:{version:number})=>v.version)).toEqual([2,1])
    expect((await s.call('validateResearchCitations',context.snapshot,{id:agent})).status).toBe(409)
    expect((await s.call('researchFileExcerpt',null,{id:f.id},0,excerptQuery)).status).toBe(409)
    expect((await s.call('researchFileContent',null,{id:f.id},0,'?version=1')).bytes.toString()).toContain('SECRET_MARKER')
    expect(()=>s.db.prepare("UPDATE research_file_versions SET document='{}' WHERE file_id=?").run(f.id)).toThrow('Immutable research source version')
    expect(()=>s.db.prepare("DELETE FROM research_file_pages WHERE file_id=?").run(f.id)).toThrow('Immutable research source text')
    const key=String(s.db.prepare('SELECT blob_key FROM research_file_versions WHERE file_id=? AND version=2').get(f.id)!.blob_key)
    writeFileSync(join(s.config.blobRoot,key),'TAMPERED_SYNTHETIC_CONTENT')
    expect((await s.call('researchFileContent',null,{id:f.id})).status).toBe(503)
  })
  it('extracts PDF/txt/md/csv using existing parser and preserves image/code/unsupported originals without invented text',async()=>{
    const s=await setup(),c=await s.create()
    const pdf=syntheticPdf(),file=await s.ok('importResearchFile',{expectedCollectionVersion:c.version,filename:'synthetic.pdf',mediaType:'application/pdf',contentBase64:pdf.toString('base64')},{id:c.id})
    expect(file.extraction).toBe('text_extracted');expect(file.pageCount).toBe(2)
    expect((await s.call('researchFileContent',null,{id:file.id})).bytes).toEqual(pdf)
    for(const [name,type] of [['table.csv','text/csv'],['notes.md','text/markdown'],['notes.txt','text/plain']])expect((await s.upload(c.id,'CSV_MARKER,value\nsynthetic,1',name,type)).extraction).toBe('text_extracted')
    for(const [name,type] of [['image.png','image/png'],['script.py','text/x-python'],['assets.zip','application/zip']]){
      const f=await s.upload(c.id,'SYNTHETIC_ORIGINAL_ONLY',name,type);expect(f.extraction).toBe('original_only');expect(f.pageCount).toBe(0)
      expect((await s.ok('researchFile',null,{id:f.id})).preview).toEqual([])
      expect((await s.call('researchFileContent',null,{id:f.id})).bytes.toString()).toBe('SYNTHETIC_ORIGINAL_ONLY')
    }
    const bad=await s.upload(c.id,'%PDF-1.4\nbroken','broken.pdf','application/pdf');expect(bad.extraction).toBe('extraction_failed');expect(bad.extractionReason).toBe('FILE_PARSE_FAILED')
    expect(await s.ok('researchLibrarySearch',null,{},0,'?q=SYNTHETIC_ORIGINAL_ONLY')).toEqual([])
  })
  it('bounds keyword snippets, preserves exact char coordinates and rejects changes to agent bindings',async()=>{
    const s=await setup(),c=await s.create(),agent=await s.own()
    for(let i=0;i<12;i++)await s.upload(c.id,'🙂 '+(' synthetic_keyword evidence '.repeat(120))+'尾部')
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent})
    const context=await s.ok('agentResearchContext',{query:'synthetic_keyword',limit:20},{id:agent})
    expect(context.characterCount).toBeLessThanOrEqual(10000);expect(context.characterCount).toBe(context.excerpts.reduce((n:number,e:{text:string})=>n+e.text.length,0))
    for(const e of context.excerpts){const p=s.db.prepare('SELECT text FROM research_file_pages WHERE file_id=? AND version=? AND page_number=?').get(e.citation.sourceId,e.citation.version,e.citation.pageNumber)!;expect(String(p.text).slice(e.citation.start,e.citation.end)).toBe(e.text);expect(e.pageCharacterCount).toBe(String(p.text).length)}
    expect((await s.ok('agentResearchContext',{query:'absent_keyword'},{id:agent})).excerpts).toEqual([])
    expect((await s.call('agentResearchContext',{query:'synthetic_keyword'},{id:agent},1)).status).toBe(404)
    const foreign=await s.own(1);expect((await s.call('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:foreign},1)).status).toBe(404)
    await s.ok('bindAgentResearchCollections',{expectedVersion:2,collectionIds:[]},{id:agent})
    expect((await s.call('validateResearchCitations',context.snapshot,{id:agent})).status).toBe(409)
  })
  it('applies existing full task ACL before retrieval and blocks late citations and cached contexts on withdrawal',async()=>{
    const s=await setup(),schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
    const p=await s.ok('createPlan',{labId:'lab_synthetic',goal:'Synthetic goal',proposedItems:[{id:'one',title:'Synthetic task',goal:'Synthetic goal',deliverable:'Result',acceptanceCriteria:'Evidence',allocation:{kind:'invitation',memberId:'member_B'},dependencies:[],schedule,inputArtifactIds:[],budget:null}],unresolvedQuestions:[]})
    const confirmed=await s.ok('confirmPlan',{expectedVersion:1},{id:p.id}),task=confirmed.taskIds[0]
    const c=await s.create('Scoped sources','task_scoped',[task]),f=await s.upload(c.id)
    expect((await s.ok('researchCollections',null,{},1)).length).toBe(0)
    const invitation=(await s.ok('task',null,{id:task},1)).pendingInvitation
    await s.ok('invitationDecision',{expectedVersion:invitation.version,expectedTaskVersion:1,decision:'accepted',comment:null},{id:invitation.id},1)
    expect((await s.ok('researchCollections',null,{},1))[0].id).toBe(c.id)
    const agent=await s.own(1);await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent},1)
    const key=randomUUID(),context=await s.ok('agentResearchContext',{query:'SECRET_MARKER'},{id:agent},1,'',key)
    const current=(await s.ok('task',null,{id:task})).task
    await s.ok('revokeAccess',{expectedVersion:current.version,memberId:'member_B',reason:'Synthetic revocation'},{id:task})
    expect((await s.call('validateResearchCitations',context.snapshot,{id:agent},1)).status).toBe(404)
    expect((await s.call('agentResearchContext',{query:'SECRET_MARKER'},{id:agent},1,'',key)).status).toBe(404)
    expect(await s.ok('researchLibrarySearch',null,{},1,'?q=SECRET_MARKER')).toEqual([])
    expect((await s.call('researchFileContent',null,{id:f.id},1)).status).toBe(404)
    const ref=context.excerpts[0].citation
    expect((await s.call('researchFileExcerpt',null,{id:f.id},1,`?version=${ref.version}&pageNumber=${ref.pageNumber}&start=${ref.start}&end=${ref.end}`)).status).toBe(404)
    const owner=await s.own();await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:owner})
    const ownContext=await s.ok('agentResearchContext',{query:'SECRET_MARKER'},{id:owner})
    await s.ok('withdrawResearchFile',{expectedVersion:f.version},{id:f.id})
    expect((await s.call('validateResearchCitations',ownContext.snapshot,{id:owner})).status).toBe(409)
    expect((await s.call('researchFileContent',null,{id:f.id},0,'?version=1')).status).toBe(404)
  })
  it('revokes task-scoped archives from the collection owner and preserves independent private originals',async()=>{
    const s=await setup(),schedule={suggested:null,hardDeadline:null,committed:null,estimatedHumanHours:null,checkpoint:null}
    const p=await s.ok('createPlan',{labId:'lab_synthetic',goal:'Synthetic task',proposedItems:[{id:'one',title:'Scoped archive',goal:'Synthetic goal',deliverable:'Result',acceptanceCriteria:'Evidence',allocation:{kind:'invitation',memberId:'member_B'},dependencies:[],schedule,inputArtifactIds:[],budget:null}],unresolvedQuestions:[]})
    const task=(await s.ok('confirmPlan',{expectedVersion:1},{id:p.id})).taskIds[0]
    const invitation=(await s.ok('task',null,{id:task},1)).pendingInvitation
    await s.ok('invitationDecision',{expectedVersion:invitation.version,expectedTaskVersion:1,decision:'accepted',comment:null},{id:invitation.id},1)
    const archive=await s.create('Task result archive','task_scoped',[task],1)
    const privateOriginal=await s.create('Independent originals','owner_private',[],1)
    const archived=await s.upload(archive.id,'SYNTHETIC_TASK_ARCHIVE text','task-result.txt','text/plain',1)
    const original=await s.upload(privateOriginal.id,'SYNTHETIC_PRIVATE_ORIGINAL text','private-original.txt','text/plain',1)
    const personalAgent=await s.own(1)
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[archive.id,privateOriginal.id]},{id:personalAgent},1)
    const contextKey=randomUUID(),query={query:'SYNTHETIC_TASK_ARCHIVE'}
    const material=await s.ok('agentResearchContext',query,{id:personalAgent},1,'',contextKey)
    expect(material.excerpts).toHaveLength(1)
    expect((await s.call('researchFileContent',null,{id:archived.id},1)).bytes.toString()).toBe('SYNTHETIC_TASK_ARCHIVE text')
    expect((await s.call('researchFileContent',null,{id:archived.id})).status).toBe(200)
    const current=(await s.ok('task',null,{id:task})).task
    await s.ok('revokeAccess',{expectedVersion:current.version,memberId:'member_B',reason:'Revoke task access'},{id:task})
    expect((await s.call('task',null,{id:task},1)).status).toBe(404)
    expect((await s.call('researchFileContent',null,{id:archived.id},1)).status).toBe(404)
    expect((await s.call('validateResearchCitations',material.snapshot,{id:personalAgent},1)).status).toBe(404)
    expect((await s.call('agentResearchContext',query,{id:personalAgent},1,'',contextKey)).status).toBe(404)
    expect(await s.ok('researchLibrarySearch',null,{},1,'?q=SYNTHETIC_TASK_ARCHIVE')).toEqual([])
    expect((await s.ok('agentResearchContext',query,{id:personalAgent},1)).excerpts).toEqual([])
    expect((await s.call('researchFileContent',null,{id:archived.id})).status).toBe(200)
    expect((await s.call('researchFileContent',null,{id:original.id},1)).bytes.toString()).toBe('SYNTHETIC_PRIVATE_ORIGINAL text')
    expect((await s.ok('agentResearchContext',{query:'SYNTHETIC_PRIVATE_ORIGINAL'},{id:personalAgent},1)).excerpts).toHaveLength(1)
  })
  it('makes lab/public sharing explicit, does not grant other actors write rights and fences scope changes',async()=>{
    const s=await setup(),c=await s.create('Lab shared','lab_shared'),f=await s.upload(c.id),agent=await s.own(1)
    const username=`outside_library_${randomUUID().slice(0,8)}`,password=randomBytes(24).toString('hex')
    await s.ok('register',{username,password,displayName:'Synthetic outside personal space'},{},3)
    const outside=await s.call('login',{username,password},{},3);expect(outside.status).toBe(200)
    s.clients[3]={cookie:outside.cookie,csrf:''};s.clients[3]!.csrf=(await s.ok('session',null,{},3)).csrfToken
    expect(await s.ok('researchCollections',null,{},3)).toEqual([])
    expect((await s.call('researchFileContent',null,{id:f.id},3)).status).toBe(404)
    expect((await s.ok('researchFiles',null,{id:c.id},1))[0].id).toBe(f.id)
    expect((await s.call('updateResearchCollection',{expectedVersion:2,settings:{name:'Attempted change',scope:'public'}},{id:c.id},1)).status).toBe(404)
    expect((await s.call('importResearchFile',{expectedCollectionVersion:2,filename:'unauthorized.txt',mediaType:'text/plain',contentBase64:Buffer.from('Synthetic forbidden import').toString('base64')},{id:c.id},1)).status).toBe(404)
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent},1)
    const context=await s.ok('agentResearchContext',{query:'SECRET_MARKER'},{id:agent},1)
    await s.ok('updateResearchCollection',{expectedVersion:2,settings:{name:c.name,description:c.description,scope:'owner_private',taskIds:[]}},{id:c.id})
    expect((await s.call('validateResearchCitations',context.snapshot,{id:agent},1)).status).toBe(404)
    expect((await s.call('researchFile',null,{id:f.id},1)).status).toBe(404)
    const publicCollection=await s.ok('updateResearchCollection',{expectedVersion:3,settings:{name:c.name,scope:'public'}},{id:c.id})
    expect((await s.ok('researchCollections',null,{},2))[0].id).toBe(c.id)
    expect((await s.ok('researchCollections',null,{},3))[0].id).toBe(c.id)
    expect((await s.call('researchFileContent',null,{id:f.id},3)).status).toBe(200)
    await s.ok('withdrawResearchCollection',{expectedVersion:publicCollection.version},{id:c.id})
    expect(await s.ok('researchCollections',null,{},2)).toEqual([])
    expect(await s.ok('researchLibrarySearch',null,{},3,'?q=SECRET_MARKER')).toEqual([])
    expect((await s.call('researchFileContent',null,{id:f.id},2)).status).toBe(404)
  })
  it('includes all original source versions in backup and restores their verified bytes without reviving sessions',async()=>{
    const s=await setup(),c=await s.create(),f=await s.upload(c.id)
    await s.upload(c.id,'Version two synthetic bytes','v2.txt','text/plain',0,{fileId:f.id,expectedVersion:1})
    const destination=join(s.dir,'backup'),restored=join(s.dir,'restored')
    expect(backup(s.config,destination,'synthetic-operator','a'.repeat(40),'synthetic-config').artifacts).toBe(2)
    const manifest=JSON.parse(readFileSync(join(destination,'manifest.json'),'utf8'));expect(manifest.files).toHaveLength(2)
    expect(restore(destination,restored,'synthetic-operator').artifacts).toBe(2)
    const db=openDatabase(join(restored,'platform.sqlite'));try{
      expect(db.prepare('SELECT count(*) n FROM research_file_versions').get()!.n).toBe(2)
      expect(db.prepare('SELECT count(*) n FROM sessions WHERE revoked_at IS NULL').get()!.n).toBe(0)
      for(const v of db.prepare('SELECT blob_key,document FROM research_file_versions').all()){const doc=JSON.parse(String(v.document));expect(sha(readFileSync(join(restored,'blobs',String(v.blob_key))))).toBe(doc.sha256)}
    }finally{db.close()}
  })
  it('retrieves reproducible Chinese keywords and reads bounded overview only for an explicit materials request',async()=>{
    const s=await setup(),c=await s.create(),agent=await s.own(),f=await s.upload(c.id,'实验设计与数据分析：这是合成科研文本。\n'+('公开合成证据。'.repeat(800)))
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent})
    const matched=await s.ok('agentResearchContext',{query:'请解释这个实验设计的注意事项'},{id:agent})
    expect(matched.retrieval).toBe('keyword');expect(matched.excerpts[0].citation.sourceId).toBe(f.id)
    const ordinary=await s.ok('agentResearchContext',{query:'明天当地天气怎么样'},{id:agent});expect(ordinary.excerpts).toEqual([])
    const overview=await s.ok('agentResearchContext',{query:'请概括这些资料'},{id:agent})
    expect(overview.retrieval).toBe('overview');expect(overview.excerpts[0].citation.start).toBe(0);expect(overview.excerpts[0].partial).toBe(true);expect(overview.characterCount).toBeLessThanOrEqual(10000)
    expect(overview.limitation).toContain('not full-document reading')
    expect((await s.ok('researchLibrarySearch',null,{},1,'?q='+encodeURIComponent('实验设计')))).toEqual([])
  })
  it('reauthorizes after asynchronous parsing and leaves no stored source or blob when collection was withdrawn',async()=>{
    const s=await setup(),c=await s.create(),original=agentFiles.extractAgentFile
    let release!:()=>void,started!:()=>void
    const ready=new Promise<void>(resolve=>{started=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
    vi.spyOn(agentFiles,'extractAgentFile').mockImplementation(async(...args)=>{const parsed=await original(...args);started();await gate;return parsed})
    const pending=s.call('importResearchFile',{expectedCollectionVersion:c.version,filename:'pending.txt',mediaType:'text/plain',contentBase64:Buffer.from('Synthetic pending input').toString('base64')},{id:c.id})
    await ready
    await s.ok('withdrawResearchCollection',{expectedVersion:c.version},{id:c.id})
    release();expect((await pending).status).toBe(404)
    expect(s.db.prepare('SELECT count(*) n FROM research_files').get()!.n).toBe(0)
    expect(readdirSync(s.config.blobRoot)).toEqual([])
  })
  it('ignores question boilerplate, keeps complete experiment IDs and ranks relevant authorized pages before limit',async()=>{
    const s=await setup(),c=await s.create(),agent=await s.own()
    await s.upload(c.id,'This is an unrelated page. The experiment value is 713. LX-7139 is a different identifier.')
    const weak=await s.upload(c.id,'Some experiment information is in this generic source.')
    const relevant=await s.upload(c.id,'General experiment background. '.repeat(120)+'LX-713 uses eight synthetic samples in the experiment.')
    const privateCollection=await s.create('Other owner private', 'owner_private',[],1)
    await s.upload(privateCollection.id,'LX-713 experiment experiment experiment hidden high relevance source','secret.txt','text/plain',1)
    await s.ok('bindAgentResearchCollections',{expectedVersion:1,collectionIds:[c.id]},{id:agent})
    expect((await s.ok('agentResearchContext',{query:'What is ZZ-NOMATCH-999?'},{id:agent})).excerpts).toEqual([])
    expect((await s.ok('agentResearchContext',{query:'请问这些资料中的 ZZ-NOMATCH-999 是什么'},{id:agent})).excerpts).toEqual([])
    const exact=await s.ok('agentResearchContext',{query:'What is LX-713?',limit:1},{id:agent})
    expect(exact.excerpts).toHaveLength(1);expect(exact.excerpts[0].citation.sourceId).toBe(relevant.id)
    const ranked=await s.ok('researchLibrarySearch',null,{},0,'?q='+encodeURIComponent('LX-713 experiment')+'&limit=1')
    expect(ranked[0].citation.sourceId).toBe(relevant.id);expect(ranked[0].citation.sourceId).not.toBe(weak.id)
    expect(ranked[0].text).toContain('LX-713 uses eight')
    expect(ranked[0].text).not.toContain('hidden high relevance')
  })
})

describe('large original chunk transport', {timeout:180000},()=>{
  it('resumes immutable chunks across restart, publishes once and streams the complete original without breaking old lists',async()=>{
    const s=await setup(),c=await s.create(),uploadId=randomUUID(),part=Buffer.alloc(1048576,73);
    const count=Number(process.env.ACCEPTCAT_LARGE_FILE_MIB||11);expect(count).toBeGreaterThan(10);expect(count).toBeLessThanOrEqual(512);
    const digest=createHash('sha256');for(let i=0;i<count;i++)digest.update(part);const expected=digest.digest('hex');
    const begin={uploadId,filename:'synthetic-large.pptx',mediaType:'application/vnd.openxmlformats-officedocument.presentationml.presentation',byteLength:part.length*count,scope:'owner_private',sha256:expected};
    await s.ok('beginResearchUpload',begin,{id:c.id});
    const chunk=(index:number)=>({uploadId,index,contentBase64:part.toString('base64')});
    expect((await s.call('putResearchUploadPart',chunk(0),{id:c.id},1)).status).toBe(404);
    await s.ok('putResearchUploadPart',chunk(0),{id:c.id});await s.ok('putResearchUploadPart',chunk(0),{id:c.id});
    expect((await s.call('putResearchUploadPart',{...chunk(0),contentBase64:Buffer.alloc(part.length,74).toString('base64')},{id:c.id})).status).toBe(409);
    expect((await s.call('completeResearchUpload',{uploadId,expectedCollectionVersion:1},{id:c.id})).status).toBe(409);
    await s.restart();expect((await s.ok('beginResearchUpload',begin,{id:c.id})).receivedParts).toEqual([0]);
    for(let i=1;i<count;i++)await s.ok('putResearchUploadPart',chunk(i),{id:c.id});
    const key=randomUUID(),body={uploadId,expectedCollectionVersion:1};
    const file=await s.ok('completeResearchUpload',body,{id:c.id},0,'',key);
    expect(file).toMatchObject({byteLength:part.length*count,sha256:expected,extraction:'original_only'});
    await s.restart();expect((await s.ok('completeResearchUpload',body,{id:c.id},0,'',key)).id).toBe(file.id);
    expect((await s.ok('researchFiles',null,{id:c.id})).length).toBe(1);
    expect((await s.call('researchFiles',null,{id:c.id},0,'',randomUUID(),false)).value.data).toEqual([]);
    const response=await s.streamOriginal(file.id);expect(response.status).toBe(200);
    const downloaded=createHash('sha256');let size=0;for await(const bytes of response.body as any){size+=bytes.length;downloaded.update(bytes);}
    expect(size).toBe(part.length*count);expect(downloaded.digest('hex')).toBe(expected);
    expect((await s.call('researchFileContent',null,{id:file.id},1)).status).toBe(404);
    expect(s.db.prepare('SELECT count(*) n FROM research_file_versions WHERE file_id=?').get(file.id)!.n).toBe(1);
    expect(readdirSync(join(s.config.blobRoot,'.uploads'))).toEqual([]);
    await s.upload(c.id,'small original survives','small.txt');
    expect((await s.call('researchFiles',null,{id:c.id},0,'',randomUUID(),false)).value.data.map((f:any)=>f.filename)).toEqual(['small.txt']);
  });
  it('rechecks scope and optimistic versions after chunks, preserving staged data for an explicit retry',async()=>{
    const s=await setup(),c=await s.create(),uploadId=randomUUID(),bytes=Buffer.from('synthetic original');
    const begin={uploadId,filename:'synthetic.pptx',mediaType:'application/octet-stream',byteLength:bytes.length,scope:'owner_private'};
    await s.ok('beginResearchUpload',begin,{id:c.id});
    const shared=await s.ok('updateResearchCollection',{expectedVersion:1,settings:{name:c.name,scope:'lab_shared'}},{id:c.id});
    expect((await s.call('putResearchUploadPart',{uploadId,index:0,contentBase64:bytes.toString('base64')},{id:c.id})).status).toBe(409);
    const restored=await s.ok('updateResearchCollection',{expectedVersion:shared.version,settings:{name:c.name,scope:'owner_private'}},{id:c.id});
    await s.ok('putResearchUploadPart',{uploadId,index:0,contentBase64:bytes.toString('base64')},{id:c.id});
    expect((await s.call('completeResearchUpload',{uploadId,expectedCollectionVersion:1},{id:c.id})).value.error.code).toBe('VERSION_CONFLICT');
    const saved=await s.ok('completeResearchUpload',{uploadId,expectedCollectionVersion:restored.version},{id:c.id});
    expect((await s.call('researchFileContent',null,{id:saved.id})).bytes).toEqual(bytes);
  });
  it('rejects wrong part lengths, mismatched hashes, excessive size, missing credentials and changed upload manifests',async()=>{
    const s=await setup(),c=await s.create(),uploadId=randomUUID();
    const begin={uploadId,filename:'synthetic.pptx',mediaType:'application/octet-stream',byteLength:4,sha256:'a'.repeat(64),scope:'owner_private'};
    expect((await s.call('beginResearchUpload',begin,{id:c.id},99)).status).toBe(401);
    expect((await s.call('beginResearchUpload',{...begin,byteLength:512*1048576+1},{id:c.id})).status).toBe(400);
    await s.ok('beginResearchUpload',begin,{id:c.id});
    expect((await s.call('beginResearchUpload',{...begin,filename:'changed.pptx'},{id:c.id})).status).toBe(409);
    expect((await s.call('putResearchUploadPart',{uploadId,index:0,contentBase64:'eA=='},{id:c.id})).status).toBe(400);
    await s.ok('putResearchUploadPart',{uploadId,index:0,contentBase64:Buffer.from('abcd').toString('base64')},{id:c.id});
    expect((await s.call('completeResearchUpload',{uploadId,expectedCollectionVersion:1},{id:c.id})).status).toBe(400);
    expect((await s.ok('researchFiles',null,{id:c.id})).length).toBe(0);
    expect(readdirSync(s.config.blobRoot).filter(n=>n.endsWith('.upload'))).toEqual([]);
  });
});
