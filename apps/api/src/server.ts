import {personalWorkProjection} from "./personal-work-compat.js"
import {frozenOutcomeExecutionProjection, runTeamWork, notifyTeamDecision} from './team-work.js'
import { taskHomeProjection, taskWorkflowProjection, teamCoordinationProjection } from './task-workflow-compat.js'
import { taskProgressProjection } from './task-progress-compat.js'
import { teamProgressCommands } from './task-progress.js'
import {runWorkContext} from './work-context.js'
import {workContextProjection} from './work-context-compat.js'
import {runLibraryIndex} from './library-index.js'
import {runTeamLibrary} from './team-library.js'
import {runGroupSharing,type GroupSharingCommand} from './group-sharing.js'
import { ReuseService, reuseCommands } from './reuse.js'
import { registerLocalDsh, type DshTransport } from './local-dsh.js'
import {labMembershipCommands,runLabMembership,type LabMembershipCommand} from './lab-membership.js'
import {teamLabId} from './lab-access.js'
import {PeerLibraryService} from './peer-library.js'
import type { ReuseCommand } from './reuse.js'
import { AiService, aiCommands } from './ai.js'
import { planningColleagueReader } from './planning-colleague.js'
import type { AiCommand } from './ai.js'
import { reconcile, type ModelCall } from './execution-worker.js'
import Fastify from 'fastify'
import {runSkills,type SkillCommand} from './skills.js'
import {runLibraryLearning,type LibraryLearningCommand} from './library-learning.js'
import { ResearchLibraryService, parseResearchImport, type ResearchLibraryCommand, type LibraryRequest } from './research-library.js'
import { ResearchUploads } from './research-uploads.js'
import { unlink } from 'node:fs/promises'
import { FeishuService } from './feishu.js'
import { FeishuLibraryService } from './feishu-library.js'
import { FeishuBitableClient } from './integrations/feishu-bitable.js'
import { FeishuClient, type FeishuTransport } from './integrations/feishu-client.js'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { AgentFileUploadMediaType, contractVersion, data, Health, ErrorResponse, errorStatus, routes, outcomeFollowUpCapabilityHeader, outcomeFollowUpCapabilityVersion, personalModelCapabilityHeader, personalModelCapabilityVersion, teamHandoffCapabilityHeader, teamHandoffCapabilityVersion } from '@research-agent-platform/contracts'
import { openDatabase, openReadDatabase, readTransaction, checkDatabase, transaction } from './database.js'
import { checkStorage } from './storage.js'
import type { Config } from './config.js'
import { authenticate, cookieToken, csrfToken, hash, login, requireCsrf, signingKey } from './auth.js'
import { Collaboration, collaborationCommands } from './collaboration.js'
import type { CollaborationCommand } from './collaboration.js'
import type { RequestFor } from '@research-agent-platform/contracts'
import { cleanBlobs } from './coordination.js'
import { ApiError, fail } from './errors.js'
import type { AuthValidationField } from './errors.js'
import { register } from './registration.js'
import { personalModelCommands, runPersonalModel } from './personal-models.js'
import { beginPersonalModelProbe, checkPersonalModel, finishPersonalModelProbe, type PersonalModelProbeTransport } from './personal-model-probes.js'
import {planningModelRuntime} from './planning-model.js'
import { isLabManager, managerInvites, createManagerInvite, revokeManagerInvite } from './invite-management.js'
import { labAiRuntime, labAiSettings, updateLabAiSettings } from './lab-ai-settings.js'
import { extractAgentFile } from './agent-files.js'
import { assistantWorkspaceChatSourceContent } from './assistant-workspace-setup.js'
import { assistantWorkbenchLearnedGuidance, standaloneWorkbenchLearnedGuidance } from './assistant-workbench-learned.js'
import { ChatService } from './chat.js'
import { listTaskChains, readTaskChain } from './task-chain-read.js'
import { readAssistantTopicInspection } from './assistant-topics.js'
import { beginConnectionProbe, finishConnectionProbe } from './agent-connections.js'
import { callExternalAgent, type ExternalAgentCall } from './external-agent-client.js'
import type { ChatCommand } from './chat.js'
import { reconcileChat } from './chat-reconciliation.js'
import { OpenImBridge } from './openim-bridge.js'
import { OpenImClient } from './openim-client.js'
import { OpenImCallbacks } from './openim-callback.js'
import { readCommunityCatalog, readCommunityEntry } from './community-catalog.js'
import { assistantLiteratureCommands, runAssistantLiterature, type AssistantLiteratureCommand } from './assistant-literature.js'
import type { ArxivSearch } from './arxiv-recommendations.js'
import { refreshWorkbenchLiterature } from './workbench-literature-refresh.js'
import { refreshPersonalPriorities } from './personal-priority.js'
import { registerAndroidPushDevice, unregisterAndroidPushDevice } from './android-push-devices.js'
import { readScopedMemory, writeScopedMemory } from './scoped-memory-context.js'
import { isMemoryControlCommand, runMemoryControl } from './memory-control.js'
import { previewTeamTree } from './team-tree-model.js'
import { confirmTeamTree, prepareTeamHandoff } from './team-tree-proposal.js'
import { teamTreeReceiptProjection } from './team-tree-compat.js'
import { turnProgress } from './continuous-chat.js'
import { prepareLiveTurnRevision, readLiveTurn, waitForLiveTurn } from './live-chat-turn.js'
import { chatTextProjection, legacyDisplayProgress } from './chat-text-compat.js'
import { analyzeProject, assistReview, suggestLabWorkRule } from './project-insights.js'
import { runOutcomeArchive } from './outcome-archive.js'
import { previewOutcomeRevisionMethod } from './outcome-revision-preview.js'
import { projectInsightStateCommands, runProjectInsightState } from './project-insight-settings.js'
import { runTeamProjectCollaboration } from './team-project-collaboration.js'

export function createServer(config: Config, options:{imClient?:OpenImClient;externalCall?:ExternalAgentCall;feishuTransport?:FeishuTransport;dshTransport?:DshTransport;literatureSearch?:ArxivSearch;literatureModel?:ModelCall;priorityModel?:ModelCall;teamTreeModel?:ModelCall;personalModelProbeTransport?:PersonalModelProbeTransport;projectInsightModel?:ModelCall;learnedGuidanceModel?:ModelCall}={}) {
  if(options.learnedGuidanceModel&&config.mode!=='test')throw new Error('Injected learned guidance provider is test-only')
  if(options.projectInsightModel&&config.mode!=='test')throw new Error('Injected project insight provider is test-only')
  if(options.dshTransport&&config.mode!=='test')throw new Error('Injected DSH transport is test-only')
  if(options.imClient&&config.mode!=='test')throw new Error('Injected OpenIM clients are test-only')
  if(options.externalCall&&config.mode!=='test')throw new Error('Injected external Agent clients are test-only')
  if(options.feishuTransport&&config.mode!=='test')throw new Error('Injected Feishu transport is test-only')
  if((options.literatureSearch||options.literatureModel)&&config.mode!=='test')throw new Error('Injected literature providers are test-only')
  if(options.priorityModel&&config.mode!=='test')throw new Error('Injected priority provider is test-only')
  if(options.teamTreeModel&&config.mode!=='test')throw new Error('Injected team tree model is test-only')
  if(options.personalModelProbeTransport&&config.mode!=='test')throw new Error('Injected personal model probe transport is test-only')
  const imClient=options.imClient??new OpenImClient(config)
  const app = Fastify({ logger: false, bodyLimit: 1048576, requestIdHeader: false, genReqId: () => randomUUID(), requestTimeout: 10000 })
  let db: ReturnType<typeof openDatabase> | undefined
  let readDb: ReturnType<typeof openReadDatabase> | undefined
  let liveTurnRevision: ReturnType<typeof prepareLiveTurnRevision> | undefined
  function database() {
    try {
      if (!db) {
        db = openDatabase(config.databasePath)
        checkDatabase(db)
        signingKey(db)
      }
      return db
    } catch { db?.close(); db = undefined; fail('SERVICE_UNAVAILABLE') }
  }
  function readDatabase() {
    try {
      if (!readDb) {
        readDb = openReadDatabase(config.databasePath)
        signingKey(readDb)
      }
      return readDb
    } catch { readDb?.close(); readDb = undefined; fail('SERVICE_UNAVAILABLE') }
  }
  app.addHook('onClose', async () => { readDb?.close(); db?.close() })
  registerLocalDsh(app, database, config, options.dshTransport)
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Contract-Version', contractVersion)
    reply.header('X-AcceptCat-Scoped-Memory', 'files-v1')
    reply.header(personalModelCapabilityHeader, personalModelCapabilityVersion)
    reply.header('X-Content-Type-Options', 'nosniff')
  })
  const authValidationMessages={username:'用户名只能使用字母、数字、下划线或短横线，长度为 1 到 100 个字符。',password:'密码至少需要 8 个字符。',inviteCode:'请输入有效的邀请码。',displayName:'请输入 1 到 200 个字符的显示名称。'} satisfies Record<AuthValidationField,string>
  function error(code: keyof typeof errorStatus, requestId: string, field?:AuthValidationField) {
    const fileErrors:Partial<Record<keyof typeof errorStatus,string>>={EXTERNAL_CONSENT_REQUIRED:'请明确同意将本条文字发送至该 Agent 的外部服务。',EXTERNAL_FILES_UNSUPPORTED:'外部 Agent 暂不支持附件读取，请仅发送本条文字。',EXTERNAL_SCOPE_UNSUPPORTED:'外部 Agent 仅支持文字私聊，不支持任务安排。',EXTERNAL_ENDPOINT_UNSAFE:'外部服务须为公开 HTTPS 地址，不允许内部地址、重定向或 URL 凭据。',FILE_UNSUPPORTED:'仅支持 PDF 或 UTF-8 编码的 TXT、Markdown、CSV、HTML 文件。',FILE_TOO_LARGE:'文件不能超过 10 MiB。',FILE_INVALID_ENCODING:'文本文件必须为有效的 UTF8 编码。',FILE_ENCRYPTED:'无法读取加密 PDF，请解密后重新发送。',FILE_NO_TEXT:'文件没有可提取的文字。HTML 只读取静态正文，扫描 PDF 需要先做 OCR。',FILE_PARSE_FAILED:'文件损坏或无法解析，请换一个文件。',FILE_PARSE_TIMEOUT:'文件解析超时，请减少页数后重试。',FILE_EXTRACTION_LIMIT:'文件超过 200 页、20 万字符或解析资源上限。',FILE_PAGE_UNAVAILABLE:'选择的页码不在这个附件中。'}
    const message=fileErrors[code]??(code==='VALIDATION_ERROR'?(field?authValidationMessages[field]:'请检查填写内容和请求格式。'):code==='NOT_IMPLEMENTED'?'Endpoint is not implemented in B3.':'Request could not be completed.')
    return ErrorResponse.parse({ error: { code, message, requestId } })
  }
  app.get('/api/v1/health/live', async () => data(Health).parse({ data: { status: 'ok', contractVersion, checks: { database: 'not_checked', storage: 'not_checked', authentication: 'not_checked', harness: 'not_verified' } } }))
  app.get('/api/v1/health/ready', async (_request, reply) => {
    let database: 'ok' | 'unavailable' = 'unavailable'
    let storage: 'ok' | 'unavailable' = 'unavailable'
    try {
      if (!existsSync(config.databasePath)) throw new Error('Database missing')
      db ??= openDatabase(config.databasePath)
      checkDatabase(db); signingKey(db); database = 'ok'
    } catch { db?.close(); db = undefined /* Do not return database paths, SQL, or exceptions. */ }
    try { await checkStorage(config.blobRoot); storage = 'ok' } catch { /* Same privacy boundary. */ }
    const ok = database === 'ok' && storage === 'ok'
    reply.code(ok ? 200 : 503)
    return data(Health).parse({ data: { status: ok ? 'ok' : 'unavailable', contractVersion, checks: { database, storage, authentication: database, harness: 'not_verified' } } })
  })
  app.post('/api/v1/im/callback/:key/:command', async request=>{
    const params=request.params as {key:string;command:string},connection=database(),callbacks=new OpenImCallbacks(new OpenImBridge(connection,config,imClient))
    callbacks.authenticate(params.key)
    const header=(name:string)=>typeof request.headers[name]==='string'?String(request.headers[name]):''
    return transaction(connection,()=>callbacks.handle(params.command,request.body as Record<string,unknown>,{userID:header('x-rap-openim-operator'),platform:header('x-rap-openim-platform'),policy:header('x-rap-openim-policy'),operationID:header('operationid')}))
  })
  app.get('/api/v1/feishu/callback',async(request,reply)=>{
    reply.header('Referrer-Policy','no-referrer').header('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'").type('text/html; charset=utf-8')
    const query=z.object({state:z.string().regex(/^[A-Za-z0-9_-]{43}$/),code:z.string().min(1).max(4096).optional(),error:z.string().max(200).optional()}).safeParse(request.query)
    let success=false
    try{
      if(!query.success||!query.data.code||query.data.error)fail('FEISHU_REAUTHORIZE')
      await new FeishuService(database(),config,new FeishuClient(options.feishuTransport)).callback(query.data.state,query.data.code)
      success=true
    }catch{/* OAuth secrets and provider errors must not enter callback HTML or logs. */}
    reply.code(success?200:400)
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DeepChat · 飞书授权</title><body><h1>${success?'飞书授权已完成':'飞书授权未完成'}</h1><p>${success?'请返回 DeepChat，点击“检查授权结果”继续。':'授权可能已取消、过期或发起授权的登录已结束。请返回 DeepChat 重新连接。'}</p></body></html>`
  })
  for (const [name, route] of Object.entries(routes)) {
    if (route.stage === 'B0') continue
    app.route({ method: route.method, url: route.path.replace(/\{(\w+)\}/g, ':$1'), ...((name==='upload'||name==='agentFileMessage'||name==='importResearchFile'||name==='saveTaskWorkingFile')?{bodyLimit:14000000}:name==='syncLearningSource'?{bodyLimit:3000000}:name==='putResearchUploadPart'?{bodyLimit:1500000}:name==='register'?{bodyLimit:8192}:{}), handler: async (request, reply) => {
      if (!route.implemented && name !== 'planRequest') fail('NOT_IMPLEMENTED')
      if (route.method !== 'GET' && request.headers.origin !== config.origin) fail('FORBIDDEN')
      const token = cookieToken(request.headers.cookie)
      // Reject malformed query numbers instead of accepting 1x, arrays, or coercing null.
      const query = { ...request.query as Record<string, unknown> }
      if ('limit' in query && typeof query.limit === 'string' && /^\d+$/.test(query.limit)) query.limit = Number(query.limit)
      if ('afterSequence' in query && typeof query.afterSequence === 'string' && /^\d+$/.test(query.afterSequence)) query.afterSequence = Number(query.afterSequence)
      if ('beforeSeq' in query && typeof query.beforeSeq === 'string' && /^\d+$/.test(query.beforeSeq)) query.beforeSeq = Number(query.beforeSeq)
      if (name === 'listAssistantLongMemory' && typeof query.offset === 'string' && /^\d+$/.test(query.offset)) query.offset = Number(query.offset)
      if(name==='researchFileContent')for(const field of ['version','offset','length'])if(typeof query[field]==='string'&&/^\d+$/.test(query[field] as string))query[field]=Number(query[field])
      if(name==='researchFileExcerpt')for(const field of ['version','pageNumber','start','end'])if(typeof query[field]==='string'&&/^\d+$/.test(query[field] as string))query[field]=Number(query[field])
      if((name==='upload'||name==='agentFileMessage') && typeof (request.body as {contentBase64?:unknown})?.contentBase64==='string' && (request.body as {contentBase64:string}).contentBase64.length>13981016) fail(name==='agentFileMessage'?'FILE_TOO_LARGE':'PAYLOAD_TOO_LARGE')
      if(name==='agentFileMessage'&&typeof (request.body as {mediaType?:unknown})?.mediaType==='string'&&!AgentFileUploadMediaType.safeParse((request.body as {mediaType:string}).mediaType).success)fail('FILE_UNSUPPORTED')
      const parsed = route.request.safeParse({ params: request.params, query, headers: route.idempotent ? { 'Idempotency-Key': request.headers['idempotency-key'] } : {}, body: route.method === 'GET' ? null : request.body })
      if (!parsed.success) {
        const field=['login','register'].includes(name)?parsed.error.issues.find(issue=>issue.path[0]==='body'&&typeof issue.path[1]==='string'&&Object.hasOwn(authValidationMessages,issue.path[1]))?.path[1] as AuthValidationField|undefined:undefined
        fail('VALIDATION_ERROR',field)
      }
      reply.code(route.status)
      const longChatText = request.headers['x-acceptcat-chat-text'] === 'long-v1'
      const chatBudgetReason = request.headers['x-acceptcat-chat-budget'] === 'reason-v1'
      const chatModelReason = request.headers['x-acceptcat-chat-model'] === 'reason-v1'
      const learnedSources = request.headers['x-acceptcat-learned-sources'] === 'files-v1'
      if (name === 'chatTurn' || name === 'chatTurnProgress' || name === 'chatTurnLive') {
        const id = (parsed.data.params as {id:string}).id
        const read = <T,>(project: (chat: ChatService) => T) => {
          const connection = readDatabase()
          return readTransaction(connection, () => {
            const actor = authenticate(connection, token)
            const labAi = labAiRuntime(connection, teamLabId(actor), config)
            const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot, labAi), config, Date.now, {readOnly:true,chatBudgetReason,chatModelReason})
            return project(chat)
          })
        }
        if (name === 'chatTurn') return read(chat => teamTreeReceiptProjection(name, routes.chatTurn.response.parse({data:chat.turn(id)}), request.headers['x-acceptcat-team-tree']==='preview-v1'))
        if (name === 'chatTurnProgress') return read(chat => {
          const progress = turnProgress(chat,id,request.headers['x-acceptcat-agent-progress']==='activity-v1')
          return routes.chatTurnProgress.response.parse({data:longChatText ? progress : legacyDisplayProgress(progress)})
        })
        const controller = new AbortController()
        const abort = () => controller.abort()
        request.raw.once('aborted', abort)
        reply.raw.once('close', abort)
        if (request.raw.aborted || reply.raw.destroyed) abort()
        try {
          const revision = () => (liveTurnRevision ??= prepareLiveTurnRevision(readDatabase()))(id)
          // Capture the revision in the same authorized transaction as its
          // projection. An independent commit after it is still observable.
          const live = await waitForLiveTurn(() => read(chat => ({ data: readLiveTurn(chat,id), revision: revision() })),
            revision,
            (parsed.data as RequestFor<'chatTurnLive'>).query.cursor, controller.signal)
          if (!longChatText) live.data = { ...live.data, progress: legacyDisplayProgress(live.data.progress) }
          return routes.chatTurnLive.response.parse(live)
        } catch (error) {
          if (controller.signal.aborted && (request.raw.aborted || reply.raw.destroyed)) {
            reply.hijack()
            return reply
          }
          throw error
        } finally {
          request.raw.off('aborted', abort)
          reply.raw.off('close', abort)
        }
      }
      const connection = database()
      if (name === 'register') return routes.register.response.parse(await register(connection,parsed.data as RequestFor<'register'>,request.ip))
      if(name==='communityCatalog'||name==='communityCatalogEntry'){
        authenticate(connection,token)
        return route.response.parse(name==='communityCatalog'?readCommunityCatalog(connection,config):readCommunityEntry(connection,config,(parsed.data.params as {id:string}).id))
      }
      if(route.stage==='FEISHU1'){
        const authorized=()=>{const actor=authenticate(connection,token);if(route.method!=='GET')requireCsrf(actor,request.headers['x-csrf-token']);return actor}
        const actor=authorized(),service=new FeishuService(connection,config,new FeishuClient(options.feishuTransport))
        const controller=new AbortController();request.raw.once('aborted',()=>controller.abort());reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
        const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(25000)])
        let result:unknown
        if(name==='feishuStatus')result=transaction(connection,()=>service.status(actor))
        else if(name==='connectFeishu')result=transaction(connection,()=>service.connect(actor,token,(parsed.data as RequestFor<'connectFeishu'>).body.libraryRead))
        else if(name==='disconnectFeishu')result=transaction(connection,()=>service.disconnect(actor))
        else if(name==='previewFeishuDocument')result=await service.preview(actor,(parsed.data as RequestFor<'previewFeishuDocument'>).body.url,authorized,signal)
        else if(name==='feishuLibraries')result=new FeishuLibraryService(connection,config,new FeishuBitableClient(options.feishuTransport)).list(actor)
        else if(name==='bindFeishuLibrary')result=await new FeishuLibraryService(connection,config,new FeishuBitableClient(options.feishuTransport)).bind(actor,(parsed.data as RequestFor<'bindFeishuLibrary'>).body,(parsed.data as RequestFor<'bindFeishuLibrary'>).headers['Idempotency-Key']!,authorized,signal)
        else if(name==='queryFeishuLibrary')result=await new FeishuLibraryService(connection,config,new FeishuBitableClient(options.feishuTransport)).query(actor,(parsed.data as RequestFor<'queryFeishuLibrary'>).body,authorized,signal)
        else result=await service.import(actor,(parsed.data as RequestFor<'importFeishuSnapshot'>).body,(parsed.data as RequestFor<'importFeishuSnapshot'>).headers['Idempotency-Key']!,authorized,signal)
        authorized();return route.response.parse(result)
      }
      if(route.stage==='LIBRARY1'){
        const input=parsed.data as unknown as LibraryRequest
        const authorized=()=>{const actor=authenticate(connection,token);if(route.method!=='GET')requireCsrf(actor,request.headers['x-csrf-token']);return new ResearchLibraryService(connection,actor,config.blobRoot,request.headers['x-acceptcat-originals']==='chunked-v1'||['beginResearchUpload','putResearchUploadPart','completeResearchUpload'].includes(name))}
        if(name==='researchFileContent'){
          const {file,stream}=await authorized().originalStream(input.params.id!,query.version as number|undefined,query.offset as number|undefined,query.length as number|undefined)
          try{authorized().file(input.params.id!)}catch(error){stream.destroy();throw error}
          reply.header('Content-Type',file.mediaType);reply.header('Content-Length',query.length??file.byteLength);reply.header('Content-Disposition',`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
          return reply.send(stream)
        }
        if(name==='beginResearchUpload')return route.response.parse({data:await new ResearchUploads(authorized()).begin(input.params.id!,(parsed.data as RequestFor<'beginResearchUpload'>).body)})
        if(name==='putResearchUploadPart')return route.response.parse({data:await new ResearchUploads(authorized()).part(input.params.id!,(parsed.data as RequestFor<'putResearchUploadPart'>).body)})
        if(name==='completeResearchUpload'){
          const cached=transaction(connection,()=>{
            const library=authorized()
            return connection.prepare('SELECT 1 FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(library.actor.id,name,input.params.id!,input.headers['Idempotency-Key']!)?library.run(name,input):undefined
          })
          if(cached)return route.response.parse(cached)
          const uploads=new ResearchUploads(authorized()),body=(parsed.data as RequestFor<'completeResearchUpload'>).body
          const manifest=await uploads.manifest(input.params.id!,body.uploadId)
          authorized().authorizeOriginal(input.params.id!,manifest.input,body.expectedCollectionVersion)
          const original=await uploads.assemble(input.params.id!,body.uploadId)
          let library:ResearchLibraryService|undefined
          try {
            const result=transaction(connection,()=>{library=authorized();return library.run(name,input,undefined,original)})
            await uploads.clear(body.uploadId).catch(()=>{})
            return route.response.parse(result)
          } catch(error){if(library)cleanBlobs(library.createdBlobs);throw error}
          finally{await unlink(original.path).catch(()=>{})}
        }
        let extraction:Awaited<ReturnType<typeof parseResearchImport>>|undefined
        if(name==='importResearchFile'){
          const initial=transaction(connection,()=>{const library=authorized();const cached=connection.prepare('SELECT request_hash FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?').get(library.actor.id,name,input.params.id!,input.headers['Idempotency-Key']!);if(cached)return library.run(name,input);library.authorizeImport(input.params.id!,(parsed.data as RequestFor<'importResearchFile'>).body);return null})
          if(initial)return route.response.parse(initial)
          const controller=new AbortController();request.raw.once('aborted',()=>controller.abort());reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
          extraction=await parseResearchImport((parsed.data as RequestFor<'importResearchFile'>).body,controller.signal)
          if(controller.signal.aborted)fail('INVALID_STATE')
        }
        let library:ResearchLibraryService|undefined
        try{return transaction(connection,()=>{
          library=authorized()
          reply.code(route.status);return route.response.parse(library.run(name as ResearchLibraryCommand,input,extraction))
        })}catch(error){if(library)cleanBlobs(library.createdBlobs);throw error}
      }
      const cookie = (value: string, maxAge: number) => `rap_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.mode === 'production' ? '; Secure' : ''}`
      if (name === 'login') {
        const input = parsed.data as RequestFor<'login'>
        const loggedIn = await login(connection, input.body.username, input.body.password, request.ip, token)
        reply.header('Set-Cookie', cookie(loggedIn.token, 43200))
        return transaction(connection, () => {
          const actor = authenticate(connection, loggedIn.token)
          return routes.login.response.parse({ data: new Collaboration(connection, actor).member(loggedIn.memberId) })
        })
      }
      if(name==='agentFileMessage'){
        const input=parsed.data as RequestFor<'agentFileMessage'>
        const automaticWorkbenchEdit=request.headers['x-acceptcat-workbench-edit']==='html-v1'
        const personalFileDelegation=request.headers['x-acceptcat-file-delegation']==='files-v1'
        const semanticFileDelegation=personalFileDelegation&&request.headers['x-acceptcat-owner-file-routing']==='semantic-v1'
        const authorized=()=>{const actor=authenticate(connection,token);requireCsrf(actor,request.headers['x-csrf-token']);const runtime=labAiRuntime(connection,actor.labId,config);return new ChatService(new Collaboration(connection,actor,config.blobRoot,runtime),config,Date.now,{automaticWorkbenchEdit,personalFileDelegation,semanticFileDelegation})}
        const initial=transaction(connection,()=>{const chat=authorized();return {cached:chat.run('agentFileMessage',input,undefined,true)}})
        const treePreview=request.headers['x-acceptcat-team-tree']==='preview-v1'
        if(initial.cached)return chatTextProjection(name,teamTreeReceiptProjection(name,routes.agentFileMessage.response.parse(initial.cached),treePreview),longChatText)
        const controller=new AbortController();request.raw.once('aborted',()=>controller.abort());reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
        const extraction=await extractAgentFile(input.body,controller.signal)
        if(controller.signal.aborted)fail('INVALID_STATE')
        let chat: ChatService | undefined
        try { return transaction(connection,()=>{chat=authorized();const result=chat.run('agentFileMessage',input,extraction);reconcileChat(connection,config);return chatTextProjection(name,teamTreeReceiptProjection(name,result,treePreview),longChatText)}) }
        catch(error) { if (chat) cleanBlobs(chat.c.createdBlobs); throw error }
      }
      if (name === 'previewTeamTaskTree') {
        const input = parsed.data as RequestFor<'previewTeamTaskTree'>
        const authorized = () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return new Collaboration(connection, actor, config.blobRoot)
        }
        const controller = new AbortController()
        request.raw.once('aborted', () => controller.abort())
        reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
        return previewTeamTree(connection, config, input, authorized, controller.signal, options.teamTreeModel)
      }
      if (name === 'analyzeTeamProject' || name === 'assistTeamReview' || name==='suggestLabWorkRule') {
        if(name==='suggestLabWorkRule'&&request.headers['x-acceptcat-work-rule-suggestions']!=='suggestions-v1')fail('NOT_IMPLEMENTED')
        const authorized = () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return new Collaboration(connection, actor, config.blobRoot)
        }
        const controller = new AbortController()
        request.raw.once('aborted', () => controller.abort())
        reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
        const result = name === 'analyzeTeamProject'
          ? await analyzeProject(connection, config, parsed.data as RequestFor<'analyzeTeamProject'>, authorized, controller.signal, options.projectInsightModel)
          : name==='assistTeamReview'
          ? await assistReview(connection, config, parsed.data as RequestFor<'assistTeamReview'>, authorized, controller.signal, options.projectInsightModel)
          : await suggestLabWorkRule(connection,config,parsed.data as RequestFor<'suggestLabWorkRule'>,authorized,controller.signal,options.projectInsightModel)
        return route.response.parse(result)
      }
      if (name === 'assistantWorkbenchChatSourceContent') {
        const input = parsed.data as RequestFor<'assistantWorkbenchChatSourceContent'>
        const bytes = transaction(connection, () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return assistantWorkspaceChatSourceContent(new ChatService(new Collaboration(connection, actor, config.blobRoot), config), input.params.id, input.body)
        })
        return reply.type('application/octet-stream').header('Content-Disposition', 'attachment').send(bytes)
      }
      if (name === 'previewOutcomeRevisionMethod') {
        const authorized = () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
        }
        const controller = new AbortController()
        request.raw.once('aborted', () => controller.abort())
        reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
        return route.response.parse(await previewOutcomeRevisionMethod(connection,
          parsed.data as RequestFor<'previewOutcomeRevisionMethod'>, authorized, controller.signal, options.learnedGuidanceModel))
      }
      if (name === 'assistantWorkbenchLearnedGuidance' || name === 'standaloneWorkbenchLearnedGuidance') {
        const controller = new AbortController()
        request.raw.once('aborted',()=>controller.abort())
        reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
        const authorized = () => {
          const actor=authenticate(connection,token)
          requireCsrf(actor,request.headers['x-csrf-token'])
          const runtime=labAiRuntime(connection,actor.labId,config)
          return new ChatService(new Collaboration(connection,actor,config.blobRoot,runtime,true),config)
        }
        const guidance = name === 'assistantWorkbenchLearnedGuidance'
          ? await assistantWorkbenchLearnedGuidance(connection,parsed.data as RequestFor<'assistantWorkbenchLearnedGuidance'>,authorized,controller.signal,options.learnedGuidanceModel)
          : await standaloneWorkbenchLearnedGuidance(connection,parsed.data as RequestFor<'standaloneWorkbenchLearnedGuidance'>,authorized,controller.signal,options.learnedGuidanceModel)
        return route.response.parse(guidance)
      }
      if(name==='probeAgentConnection'){
        const input=parsed.data as RequestFor<'probeAgentConnection'>
        const authorized=()=>{const actor=authenticate(connection,token);requireCsrf(actor,request.headers['x-csrf-token']);return new ChatService(new Collaboration(connection,actor,config.blobRoot,labAiRuntime(connection,actor.labId,config)),config)}
        const prepared=transaction(connection,()=>beginConnectionProbe(authorized(),input))
        if(prepared.cached)return route.response.parse(prepared.cached)
        const job=prepared.job!,controller=new AbortController();request.raw.once('aborted',()=>controller.abort());reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
        const result=await (options.externalCall??callExternalAgent)({endpoint:job.endpoint,model:job.model,apiKey:job.apiKey,text:'Connection check: reply briefly.',maxTokens:128,timeoutMs:15000},controller.signal)
        if(controller.signal.aborted)fail('INVALID_STATE')
        return transaction(connection,()=>finishConnectionProbe(authorized(),input,result))
      }
      if (name === 'probePersonalModel') {
        const input = parsed.data as RequestFor<'probePersonalModel'>
        const authorize = () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return actor
        }
        const prepared = transaction(connection, () => beginPersonalModelProbe(connection, authorize(), config, input))
        if ('cached' in prepared) return route.response.parse(prepared.cached)
        const controller = new AbortController()
        request.raw.once('aborted', () => controller.abort())
        reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
        const result = await checkPersonalModel(prepared.job, controller.signal, options.personalModelProbeTransport)
        const response = transaction(connection, () => {
          const finished = finishPersonalModelProbe(connection, authorize(), prepared.job, result)
          if (finished.data.persisted) reconcileChat(connection, config)
          return finished
        })
        return route.response.parse(response)
      }
      if (name === 'refreshWorkbenchLiteratureRecommendations') {
        const input = parsed.data as RequestFor<'refreshWorkbenchLiteratureRecommendations'>
        const authorized = () => {
          const actor = authenticate(connection, token)
          requireCsrf(actor, request.headers['x-csrf-token'])
          return actor
        }
        const controller = new AbortController()
        request.raw.once('aborted', () => controller.abort())
        reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
        const result = await refreshWorkbenchLiterature(connection, config, input.headers['Idempotency-Key']!, authorized,
          controller.signal, { search: options.literatureSearch, model: options.literatureModel })
        return route.response.parse(result)
      }
      if (name === 'refreshPersonalPriorities') {
        const input=parsed.data as RequestFor<'refreshPersonalPriorities'>
        const authorized=()=>{
          const actor=authenticate(connection,token)
          requireCsrf(actor,request.headers['x-csrf-token'])
          return new ChatService(new Collaboration(connection,actor,config.blobRoot),config)
        }
        const controller=new AbortController()
        request.raw.once('aborted',()=>controller.abort())
        reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort()})
        return route.response.parse(await refreshPersonalPriorities(connection,input.headers['Idempotency-Key']!,authorized,controller.signal,options.priorityModel))
      }
      if(route.stage==='IM1'&&!route.idempotent){
        const reauthorize=()=>authenticate(connection,token)
        const actor=transaction(connection,()=>{const value=reauthorize();if(route.method!=='GET')requireCsrf(value,request.headers['x-csrf-token']);return value})
        const bridge=new OpenImBridge(connection,config,imClient)
        let result:unknown
        if(name==='imSession')result={data:await bridge.session(token,(parsed.data as RequestFor<'imSession'>).body.platformID,request.headers['x-acceptcat-time-zone'])}
        else if(name==='imSync')result={data:await bridge.sync(actor,reauthorize)}
        else if(name==='imSyncConversation')result={data:await bridge.syncConversation(actor,(parsed.data.params as {id:string}).id,reauthorize)}
        else result=transaction(connection,()=>{const chat=bridge.chat(reauthorize());return {data:name==='imContacts'?bridge.contacts(chat):bridge.conversations(chat,(parsed.data.query as {imConversationID?:string}).imConversationID)}})
        transaction(connection,reauthorize)
        return route.response.parse(result)
      }
      if (name === 'assistantTopicInspection') {
        const { query } = parsed.data as RequestFor<'assistantTopicInspection'>
        connection.exec('BEGIN IMMEDIATE')
        try {
          const actor = authenticate(connection, token)
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          return routes.assistantTopicInspection.response.parse(readAssistantTopicInspection(chat, query.assistantId))
        } finally {
          // Message source ACLs can lazily initialize contact metadata. Keep the inspection read-only.
          connection.exec('ROLLBACK')
        }
      }
      if (route.stage === 'LEARNING1') {
        const execute = () => {
          const actor = authenticate(connection, token)
          if (route.method !== 'GET') requireCsrf(actor, request.headers['x-csrf-token'])
          return route.response.parse(runLibraryLearning(connection, actor.id, name as LibraryLearningCommand,
            parsed.data as RequestFor<LibraryLearningCommand>))
        }
        return route.method === 'GET' ? readTransaction(connection,execute) : transaction(connection,execute)
      }
      let collaboration: Collaboration | undefined
      const execute = () => {
        const actor = authenticate(connection, token)
        if (route.method !== 'GET') requireCsrf(actor, request.headers['x-csrf-token'])
        if (route.stage === 'ARCHIVE1') {
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          return route.response.parse(runOutcomeArchive(chat, name as Parameters<typeof runOutcomeArchive>[1],
            parsed.data as Parameters<typeof runOutcomeArchive>[2]))
        }
        if (projectInsightStateCommands.includes(name)) {
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          const result = runProjectInsightState(chat, name as Parameters<typeof runProjectInsightState>[1],
            parsed.data as Parameters<typeof runProjectInsightState>[2])
          return route.response.parse(result)
        }
        if (route.stage === 'PROJECT2') {
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          return route.response.parse(runTeamProjectCollaboration(chat, name as Parameters<typeof runTeamProjectCollaboration>[1],
            parsed.data as Parameters<typeof runTeamProjectCollaboration>[2]))
        }
        if (name === 'confirmTeamTaskTree') return confirmTeamTree(new ChatService(new Collaboration(connection, actor, config.blobRoot), config), parsed.data as RequestFor<'confirmTeamTaskTree'>)
        if (name === 'prepareTeamTaskHandoff') {
          const includeDependencySuggestions = request.headers[teamHandoffCapabilityHeader.toLowerCase()] === teamHandoffCapabilityVersion
          return prepareTeamHandoff(new ChatService(new Collaboration(connection, actor, config.blobRoot), config), parsed.data as RequestFor<'prepareTeamTaskHandoff'>, includeDependencySuggestions)
        }
        if (name === 'session') return routes.session.response.parse({ data: { member: new Collaboration(connection, actor).member(actor.id), csrfToken: csrfToken(connection, token), expiresAt: actor.expiresAt, isLabManager:isLabManager(connection,actor), spaceKind:connection.prepare('SELECT 1 FROM personal_spaces WHERE lab_id=?').get(teamLabId(actor))?'personal':'laboratory' } })
        if (route.stage === 'TASKCHAIN1') {
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          if (name === 'taskChains') {
            const { query } = parsed.data as RequestFor<'taskChains'>
            return routes.taskChains.response.parse({ data: listTaskChains(chat, query) })
          }
          const { params, query } = parsed.data as RequestFor<'taskChain'>
          return routes.taskChain.response.parse({ data: readTaskChain(chat, params.id, query) })
        }
        if (route.stage === 'MEMORY1') {
          const chat = new ChatService(new Collaboration(connection, actor, config.blobRoot), config)
          if (isMemoryControlCommand(name)) return route.response.parse(runMemoryControl(chat, name, parsed.data as RequestFor<typeof name>))
          switch (name) {
            case 'personalScopedMemory':
              return routes.personalScopedMemory.response.parse({ data: readScopedMemory(chat, 'personal') })
            case 'labScopedMemory': {
              const { params } = parsed.data as RequestFor<'labScopedMemory'>
              return routes.labScopedMemory.response.parse({ data: readScopedMemory(chat, 'lab', params.labId) })
            }
            case 'projectScopedMemory': {
              const { params } = parsed.data as RequestFor<'projectScopedMemory'>
              return routes.projectScopedMemory.response.parse({ data: readScopedMemory(chat, 'project', params.taskId) })
            }
            case 'savePersonalScopedMemory': {
              const { body, headers } = parsed.data as RequestFor<'savePersonalScopedMemory'>
              return routes.savePersonalScopedMemory.response.parse({ data: writeScopedMemory(chat, 'personal', undefined, body, headers['Idempotency-Key']!) })
            }
            case 'saveLabScopedMemory': {
              const { params, body, headers } = parsed.data as RequestFor<'saveLabScopedMemory'>
              return routes.saveLabScopedMemory.response.parse({ data: writeScopedMemory(chat, 'lab', params.labId, body, headers['Idempotency-Key']!) })
            }
            case 'saveProjectScopedMemory': {
              const { params, body, headers } = parsed.data as RequestFor<'saveProjectScopedMemory'>
              return routes.saveProjectScopedMemory.response.parse({ data: writeScopedMemory(chat, 'project', params.taskId, body, headers['Idempotency-Key']!) })
            }
            default: fail('NOT_IMPLEMENTED')
          }
        }
        if (assistantLiteratureCommands.has(name)) return route.response.parse(runAssistantLiterature(connection, actor, name as AssistantLiteratureCommand, parsed.data as RequestFor<AssistantLiteratureCommand>))
        if((labMembershipCommands as readonly string[]).includes(name))return runLabMembership(connection,actor,name as LabMembershipCommand,parsed.data as RequestFor<LabMembershipCommand>)
        if(route.stage==='PEER1')return route.response.parse(new PeerLibraryService(connection,actor,actor.csrfHash,config).run(name as keyof typeof import('@research-agent-platform/contracts').peerLibraryRoutes,parsed.data as RequestFor<keyof typeof import('@research-agent-platform/contracts').peerLibraryRoutes>))
        if (name === 'logout') {
          connection.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=?').run(new Date().toISOString(), hash(token))
          reply.header('Set-Cookie', cookie('', 0)); return { data: { loggedOut: true } }
        }
        if (name === 'bindAndroidPushDevice') {
          const { body } = parsed.data as RequestFor<'bindAndroidPushDevice'>
          return routes.bindAndroidPushDevice.response.parse(registerAndroidPushDevice(connection, actor.id, hash(token), body))
        }
        if (name === 'unbindAndroidPushDevice') {
          const { body } = parsed.data as RequestFor<'unbindAndroidPushDevice'>
          return routes.unbindAndroidPushDevice.response.parse(unregisterAndroidPushDevice(connection, actor.id, body))
        }
        if (name === 'managerInvites') return routes.managerInvites.response.parse(managerInvites(connection,actor,parsed.data as RequestFor<'managerInvites'>))
        if (name === 'createManagerInvite') return routes.createManagerInvite.response.parse(createManagerInvite(connection,actor,parsed.data as RequestFor<'createManagerInvite'>))
        if (name === 'revokeManagerInvite') return routes.revokeManagerInvite.response.parse(revokeManagerInvite(connection,actor,parsed.data as RequestFor<'revokeManagerInvite'>))
        if ((personalModelCommands as readonly string[]).includes(name)) {
          const modern = request.headers[personalModelCapabilityHeader.toLowerCase()] === personalModelCapabilityVersion
          const result = runPersonalModel(connection, actor, name as typeof personalModelCommands[number],
            parsed.data as RequestFor<typeof personalModelCommands[number]>, config, modern)
          reconcileChat(connection, config)
          return route.response.parse(result)
        }
        if (name === 'labAiSettings') return routes.labAiSettings.response.parse(labAiSettings(connection,actor,parsed.data as RequestFor<'labAiSettings'>,config))
        if (name === 'updateLabAiSettings') return routes.updateLabAiSettings.response.parse(updateLabAiSettings(connection,actor,parsed.data as RequestFor<'updateLabAiSettings'>,config))
        const labAi = labAiRuntime(connection,teamLabId(actor),config)
        collaboration = new Collaboration(connection,actor,config.blobRoot,labAi,request.headers['x-acceptcat-task-execution']==='v1')
        reconcile(connection,config)
        reconcileChat(connection,config)
        const outcomeFollowUp = request.headers[outcomeFollowUpCapabilityHeader.toLowerCase()] === outcomeFollowUpCapabilityVersion
        if(route.stage==='TEAM1'){
          const command=name as keyof typeof import('@research-agent-platform/contracts').teamWorkRoutes
          const service=new ChatService(collaboration,config)
          const result=runTeamWork(service,command,parsed.data as RequestFor<typeof command>)
          return route.response.parse(outcomeFollowUp?result:frozenOutcomeExecutionProjection(service,command,result))
        }
        if(route.stage==='INDEX1')return route.response.parse(runLibraryIndex(new ChatService(collaboration,config),name as keyof typeof import('@research-agent-platform/contracts').libraryIndexRoutes,parsed.data as RequestFor<keyof typeof import('@research-agent-platform/contracts').libraryIndexRoutes>))
        if(route.stage==='GITLIB1')return route.response.parse(runTeamLibrary(new ChatService(collaboration,config),name as keyof typeof import('@research-agent-platform/contracts').teamLibraryRoutes,parsed.data as RequestFor<keyof typeof import('@research-agent-platform/contracts').teamLibraryRoutes>))
        if(route.stage==='GROUP2')return route.response.parse(runGroupSharing(new ChatService(collaboration,config),name as GroupSharingCommand,parsed.data as RequestFor<GroupSharingCommand>))
        if(route.stage==='CONTEXT1'){
          const modern=request.headers['x-acceptcat-work-rules']==='layers-v1'
          const suggestions=modern&&request.headers['x-acceptcat-work-rule-suggestions']==='suggestions-v1'
          const body=parsed.data.body as {kind?:string;scope?:string}|null
          if(!modern&&(body?.kind==='link'||name==='savePersonalWorkRule'||name==='personalWorkRules'))fail('NOT_IMPLEMENTED')
          const result=route.response.parse(runWorkContext(new ChatService(collaboration,config),name as Parameters<typeof runWorkContext>[1],parsed.data as Parameters<typeof runWorkContext>[2]))
          return workContextProjection(result,modern,suggestions,name==='labWorkRules')
        }
        if(route.stage==='SKILL1'){const result=runSkills(new ChatService(collaboration,config),name as SkillCommand,parsed.data as RequestFor<SkillCommand>);reconcileChat(connection,config);return result}
        if(route.stage==='CHAT1'||route.stage==='IM1'){
          const automaticWorkbenchEdit=request.headers['x-acceptcat-workbench-edit']==='html-v1'
          const personalFileDelegation=request.headers['x-acceptcat-file-delegation']==='files-v1'
          const agentProgressActivity=request.headers['x-acceptcat-agent-progress']==='activity-v1'
          const semanticFileDelegation=personalFileDelegation&&request.headers['x-acceptcat-owner-file-routing']==='semantic-v1'
          const result=new ChatService(collaboration,config,Date.now,{automaticWorkbenchEdit,personalFileDelegation,semanticFileDelegation,agentProgressActivity,legacyChatText:!longChatText,chatBudgetReason:name==='chatTranscriptSync'&&chatBudgetReason,chatModelReason:name==='chatTranscriptSync'&&chatModelReason,learnedSources,liveGroupSource:request.headers['x-acceptcat-group-source']==='live-v1'}).run(name as ChatCommand,parsed.data as RequestFor<ChatCommand>)
          reconcileChat(connection,config)
          const personalTodos = request.headers['x-acceptcat-personal-todo'] === 'todo-v1'
          const todoEditing = personalTodos && request.headers['x-acceptcat-personal-todo-editing'] === 'todo-v2'
          const taskAware = taskHomeProjection(name,result,request.headers['x-acceptcat-task-home']==='v1'||name==='expandPersonalTodo'||
            name==='workbench'&&(parsed.data.query as {taskHome?:string}).taskHome==='v1')
          return chatTextProjection(name,teamTreeReceiptProjection(name,personalWorkProjection(name,taskProgressProjection(name,taskAware,request.headers['x-acceptcat-task-progress']==='progress-v1'),request.headers['x-acceptcat-task-files']==='files-v1',request.headers['x-acceptcat-workbench-jobs']==='jobs-v1',automaticWorkbenchEdit,personalFileDelegation,personalTodos,todoEditing,request.headers['x-acceptcat-workbench-source-read']==='local-v1',outcomeFollowUp),request.headers['x-acceptcat-team-tree']==='preview-v1'),longChatText)
        }
        if((reuseCommands as readonly string[]).includes(name)){const result=new ReuseService(collaboration).run(name as ReuseCommand,parsed.data as RequestFor<ReuseCommand>);reconcile(connection,config);return result}
        if((aiCommands as readonly string[]).includes(name)){
          const result=new AiService(collaboration,labAi.enabled,labAi.model,name==='planRequest'?planningModelRuntime(connection,actor,config):undefined,planningColleagueReader(new ChatService(collaboration,config))).run(name as AiCommand,parsed.data as RequestFor<AiCommand>)
          return taskHomeProjection(name,result,request.headers['x-acceptcat-task-home']==='v1')
        }
        if (!(collaborationCommands as readonly string[]).includes(name)) fail('NOT_IMPLEMENTED')
        const result=collaboration.run(name as CollaborationCommand, parsed.data as RequestFor<CollaborationCommand>)
        if(route.method!=='GET'&&name!=='placeTeamTask'&&name!=='editTeamTaskNode'&&!(teamProgressCommands as readonly string[]).includes(name))
          notifyTeamDecision(new ChatService(collaboration,config),result)
        reconcile(connection,config)
        reconcileChat(connection,config)
        if(name==='content') {const file=collaboration.coordination.artifact((parsed.data.params as {id:string}).id).model;reply.header('Content-Type',file.mediaType);reply.header('Content-Disposition',`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);return Buffer.from(result as Uint8Array)}
        const taskAware = taskHomeProjection(name,result,request.headers['x-acceptcat-task-home']==='v1'||name==='completeTeamTask')
        return teamCoordinationProjection(taskWorkflowProjection(name,taskProgressProjection(name,taskAware,request.headers['x-acceptcat-task-progress']==='progress-v1'),request.headers['x-acceptcat-task-workflow']==='handoff-v1'),collaboration.taskExecutionV1)
      }
      try {
        return transaction(connection, execute)
      } catch(error) {if(collaboration) cleanBlobs(collaboration.createdBlobs);throw error}
    } })
  }
  app.setNotFoundHandler((request, reply) => reply.code(404).send(error('NOT_FOUND', request.id)))
  app.setErrorHandler((err, request, reply) => {
    const status = (err as { statusCode?: number }).statusCode
    const code = err instanceof ApiError ? err.code : status === 413 ? request.url.includes('/agent-files')?'FILE_TOO_LARGE':'PAYLOAD_TOO_LARGE' : status === 400 || status === 415 ? 'VALIDATION_ERROR' : (err as { code?: string }).code === 'ERR_SQLITE_ERROR' && /locked|busy/i.test(String(err)) ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR'
    if (code === 'RATE_LIMITED') reply.header('Retry-After', request.routeOptions.url === routes.probePersonalModel.path ? '60' : '900')
    const httpStatus = errorStatus[code]
    if (httpStatus >= 500) {
      reply.header('X-Request-Id', request.id)
      const sqliteCode = (err as {code?:string;errcode?:number}).code === 'ERR_SQLITE_ERROR' ? (err as {errcode?:number}).errcode : undefined
      console.error('API_REQUEST_FAILED', {requestId:request.id,method:request.method,route:request.routeOptions.url,status:httpStatus,code,...(typeof sqliteCode==='number'?{sqliteCode}:{})})
    }
    reply.code(httpStatus).send(error(code, request.id,err instanceof ApiError?err.validationField:undefined))
  })
  return app
}
