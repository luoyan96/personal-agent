import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { routes, type AgentTurn, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { openDatabase, migrate, seed, transaction } from '../src/database.js'
import { hash, provisionTestAccounts } from '../src/auth.js'
import { ChatService, type TurnInput } from '../src/chat.js'
import { serviceFor } from '../src/execution-worker.js'
import { executeOwnerRead, OwnerReadRequest, revalidateOwnerRead } from '../src/owner-chat-reads.js'
import { curatorSystem } from '../src/topic-curator-prompt.js'
import { parseResearchImport, ResearchLibraryService } from '../src/research-library.js'
import { dialogueSources, ownerRecallCandidates } from '../src/dialogue-context.js'
import { personalMemoryCandidates, personalMemoryContext } from '../src/personal-memories.js'
import { linkMessageReply } from '../src/chat-message-actions.js'
import { relationshipDerivedContextCurrent } from '../src/assistant-relationship-memory.js'

const cleanup: (() => unknown)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'owner-chat-reads-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const key = join(root, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: join(root, 'db.sqlite'), BLOB_ROOT: join(root, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4173', B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(letter => ({ memberId: `member_${letter}`, username: `synthetic-${letter.toLowerCase()}`, password: 'SyntheticPassword123!' })))
  const owner = new ChatService(serviceFor(db, 'member_A', config).c, config)
  const other = new ChatService(serviceFor(db, 'member_B', config).c, config)
  const call = (s: ChatService, name: RouteName, body: unknown = null, id?: string) => transaction(db, () => {
    const request = routes[name].request.parse({ body, params: id ? { id } : {}, query: {}, headers: routes[name].method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() } })
    return (name === 'createPlan' || name === 'confirmPlan' || name === 'start' || name === 'submit' || name === 'review' ? s.c.run(name as never, request as never) : s.run(name as never, request as never)) as { data: any }
  }).data
  const privateChat = (s: ChatService) => {
    const { agent, conversation } = call(s, 'personalConversation', {})
    const turn = { id: randomUUID(), conversationId: conversation.id, agentContactId: agent.id, inputMessageId: randomUUID() } as AgentTurn
    const input: TurnInput = { dailyChat: true, ordinaryOwnerPrompt: true, context: [], budget: { maxTokens: 32000, maxSeconds: 90 }, conversationVersion: conversation.version, inputSequence: 10000 }
    const read = (request: OwnerReadRequest) => executeOwnerRead(s, turn, input, request)
    return { turn, input, agent, conversation, read, current: (result: ReturnType<typeof read>) => revalidateOwnerRead(s, turn, input, result) }
  }
  return { db, owner, other, call, own: privateChat(owner), peer: privateChat(other) }
}

it('reads only current owner memory, checks source versions, and ignores unrelated new records during revalidation', async () => {
  const f = await fixture()
  const memory = f.call(f.owner, 'createPersonalMemory', { topic: 'Raman', content: 'Raman calibration reference', scope: 'general' })
  f.call(f.other, 'createPersonalMemory', { topic: 'Raman', content: 'FOREIGN_MEMORY_CANARY', scope: 'general' })
  const result = f.own.read({ kind: 'search_memories', query: 'Raman' })
  expect(JSON.stringify(result.data)).toContain('Raman calibration reference')
  expect(JSON.stringify(result.data)).not.toContain('FOREIGN_MEMORY_CANARY')
  expect(result.sources).toMatchObject([{ kind: 'memory', id: memory.id, version: memory.version }])
  const semantic = f.own.read({ kind: 'search_memories', query: '光谱仪器的标准化办法' })
  expect(semantic.data).toMatchObject({ selection: 'semantic_candidates' })
  expect(JSON.stringify(semantic.data)).toContain('Raman calibration reference')
  expect(JSON.stringify(semantic.data)).not.toContain('FOREIGN_MEMORY_CANARY')
  const relationship = f.own.read({kind:'search_memories',query:'Raman',memoryScope:'relationship'})
  expect(JSON.stringify(relationship.data)).toContain('Raman calibration reference')
  expect(relationship.sources).toMatchObject([{kind:'memory',id:memory.id}])
  expect(f.own.read({kind:'search_memories',query:'Raman',memoryScope:'open_thread'}).sources).toEqual([])
  f.call(f.owner, 'createPersonalMemory', { topic: 'Travel', content: 'Unrelated detail', scope: 'general' })
  expect(f.own.current(result)).toBe(true)
  f.call(f.owner, 'updatePersonalMemory', { expectedVersion: memory.version, topic: memory.topic, content: 'New calibration reference', scope: 'general' }, memory.id)
  expect(f.own.current(result)).toBe(false)
  expect(() => executeOwnerRead(f.other, f.own.turn, f.own.input, { kind: 'search_memories', query: '' })).toThrow()
  expect(() => executeOwnerRead(f.owner, f.own.turn, { ...f.own.input, fileSource: { messageId: 'file' } }, { kind: 'search_memories', query: '' })).toThrow()
  expect(OwnerReadRequest.safeParse({ kind: 'read_task', id: 'task', scope: 'personal', ownerId: 'member_B' }).success).toBe(false)
})

it('reads published human lab capabilities and revokes the earlier roster when membership changes', async () => {
  const f = await fixture()
  f.db.prepare(`UPDATE chat_contact_profiles SET capability_description='核对合成星图',personality='PRIVATE_CANARY' WHERE contact_id=?`)
    .run(f.other.human().id)
  const request = {kind:'read_lab_directory',view:'capabilities',query:'星图'} as const
  const roster = f.own.read({kind:'read_lab_directory',view:'roster'})
  expect(roster.data).toMatchObject({state:'available',records:expect.arrayContaining([{displayName:f.other.human().displayName,hasPublishedCapability:true}])})
  expect(JSON.stringify(roster.data)).not.toContain('核对合成星图')
  const read = f.own.read(request)
  expect(read.data).toMatchObject({state:'available',records:expect.arrayContaining([{displayName:f.other.human().displayName,
    capabilityDescription:'核对合成星图',isRequester:false}])})
  expect(JSON.stringify(read.data)).not.toContain('PRIVATE_CANARY')
  expect(f.own.current(read)).toBe(true)
  expect(OwnerReadRequest.safeParse({...request,labId:'foreign-lab'}).success).toBe(false)
  f.db.prepare("INSERT INTO lab_memberships VALUES ('lab_synthetic','member_B','removed',?,1)").run(new Date().toISOString())
  expect(f.own.current(read)).toBe(false)
  expect(f.own.read(request).sources.map(source=>source.id)).not.toContain('member_B')
  expect(f.peer.read(request).data).toEqual({state:'unavailable'})
})

it('reads historical topics and owner messages with source withdrawal enforced at read and replay', async () => {
  const f = await fixture()
  const message = transaction(f.db, () => f.owner.message(f.own.conversation.id, { senderContactId: f.owner.human().id, origin: 'human', text: 'Raman HISTORY_CANARY', mentions: [], resources: [], actionIds: [], turnId: null }))
  const topic = f.call(f.owner, 'createAssistantTopic', { assistantId: f.own.agent.id, title: 'Raman history', summary: 'Raman decision', add: [{ section: 'decision', text: 'HISTORY_CANARY', sourceMessageId: message.id }] })
  f.call(f.owner, 'closeAssistantTopic', { expectedVersion: topic.version }, topic.id)
  const index = f.own.read({ kind: 'search_topics', query: 'Raman' }), detail = f.own.read({ kind: 'read_topic', id: topic.id })
  const history = f.own.read({ kind: 'search_history', query: 'Raman' })
  expect(JSON.stringify(index.data)).toContain('Raman history')
  expect(JSON.stringify(detail.data)).toContain('HISTORY_CANARY')
  expect(JSON.stringify(history.data)).toContain('HISTORY_CANARY')
  const semanticTopic = f.own.read({ kind: 'search_topics', query: '光谱测量的决定' })
  const semanticHistory = f.own.read({ kind: 'search_history', query: 'spectrometer' })
  expect(JSON.stringify(semanticTopic.data)).toContain('Raman decision')
  expect(JSON.stringify(semanticHistory.data)).toContain('HISTORY_CANARY')
  const classified = { ...f.own.input, ownerSemanticRouteSources: dialogueSources(f.owner, [message.id]) }
  expect(relationshipDerivedContextCurrent(f.owner, classified)).toBe(true)
  expect(f.peer.read({ kind: 'read_topic', id: topic.id }).data).toEqual({ state: 'unavailable' })
  f.db.prepare('INSERT INTO chat_message_retractions VALUES(?,?,?)').run(message.id, 'member_A', new Date().toISOString())
  expect(f.own.current(index)).toBe(false)
  expect(f.own.current(detail)).toBe(false)
  expect(f.own.current(history)).toBe(false)
  expect(f.own.current(semanticTopic)).toBe(false)
  expect(f.own.current(semanticHistory)).toBe(false)
  expect(relationshipDerivedContextCurrent(f.owner, classified)).toBe(false)
  expect(f.own.read({ kind: 'read_topic', id: topic.id }).data).toEqual({ state: 'unavailable' })
  expect(curatorSystem).not.toContain('主人')
})

it('finds exact excerpts beyond a long history prefix and pages across distant and lexical records', async () => {
  const f = await fixture()
  const past = (text: string) => f.owner.message(f.own.conversation.id, { senderContactId: f.owner.human().id, origin: 'human', text, mentions: [], resources: [], actionIds: [], turnId: null })
  const exact = 'verified-schedule-88'
  const archive = transaction(f.db, () => {
    const oldest = past('校准会议安排在星期四的午休。')
    const long = past(`${'x'.repeat(1200)} 🙂 ${exact}: 例会改到周五下午。`)
    for(let i=0;i<420;i++) past(`普通讨论 schedule ${i}`)
    const withdrawn = past(`${exact} WITHDRAWN_CANARY`)
    return { oldest, long, withdrawn }
  })
  f.db.prepare('INSERT INTO chat_message_retractions VALUES(?,?,?)').run(archive.withdrawn.id, f.owner.c.actor.id, new Date().toISOString())
  const search = { kind: 'search_history' as const, query: exact }
  const first = f.own.read(search)
  const page = first.data as { records: { id: string; text: string; start?: number; end?: number; partial?: boolean }[]; nextOffset: number | null }
  const passage = page.records.find(record => record.id === archive.long.id)!
  expect(passage).toMatchObject({ start: expect.any(Number), end: expect.any(Number), partial: true })
  expect(passage.text).toContain(`${exact}: 例会改到周五下午。`)
  expect(passage.text).toBe(archive.long.text!.slice(passage.start, passage.end))
  expect(page.records.map(record => record.id)).toContain(archive.oldest.id)
  expect(JSON.stringify(first.data)).not.toContain('WITHDRAWN_CANARY')
  expect(page.nextOffset).not.toBeNull()
  const next = f.own.read({ ...search, offset: page.nextOffset! })
  expect(next.sources.length).toBeGreaterThan(0)
  expect(next.sources.every(source => !first.sources.some(prior => source.id === prior.id))).toBe(true)
  expect(f.peer.read(search).sources).toHaveLength(0)

  const oldValue = { id: archive.long.id, sequence: archive.long.sequence, createdAt: archive.long.createdAt, text: `${'x'.repeat(900)}…` }
  const oldSources = [{ kind: 'message', id: archive.long.id, version: 1, fingerprint: hash(JSON.stringify(oldValue)) }]
  const data = { state: 'available', records: [oldValue], limited: true, selection: 'semantic_candidates' }
  const legacy = { request: search, data, sources: oldSources, fingerprint: hash(JSON.stringify({ data, sources: oldSources })) }
  expect(f.own.current(first)).toBe(true)
  expect(f.own.current(legacy)).toBe(true)
  f.db.prepare('INSERT INTO chat_message_retractions VALUES(?,?,?)').run(archive.long.id, f.owner.c.actor.id, new Date().toISOString())
  expect(f.own.current(first)).toBe(false)
  expect(f.own.current(legacy)).toBe(false)
  expect(f.own.read(search).sources.map(source => source.id)).not.toContain(archive.long.id)
})

it('revalidates pre-pagination empty memory, history and bound-library receipts', async () => {
  const f = await fixture()
  const empty = { state: 'available', records: [], limited: false, selection: 'semantic_candidates' }
  const bounded = { state: 'available', records: [], selection: 'semantic_candidates', limited: true,
    limitation: 'Bounded extracted passages only. Cite the actual filename and page when relying on a passage. Original-only assets and whole documents have not been read.' }
  for (const kind of ['search_memories', 'search_history', 'search_library'] as const) {
    const request = { kind, query: 'Synthetic protocol reference' }, data = kind === 'search_library' ? bounded : empty, sources: [] = []
    expect(f.own.read(request).data).toMatchObject({ records: [], nextOffset: null })
    expect(f.own.current({ request, data, sources, fingerprint: hash(JSON.stringify({ data, sources })) })).toBe(true)
  }
})

it('offers bounded private dialogue and topic preferences for semantic selection, then injects only selected current preferences', async () => {
  const f = await fixture()
  const allergy = f.call(f.owner, 'createPersonalMemory', { topic: '饮食禁忌', content: '对甲壳类过敏', scope: 'topic' })
  const unrelated = f.call(f.owner, 'createPersonalMemory', { topic: '旧行程', content: '旅行计划 CANARY_UNRELATED', scope: 'general' })
  const address = f.call(f.owner, 'createPersonalMemory', { topic: '称呼', content: '请叫我老师', scope: 'general' })
  const foreign = f.call(f.other, 'createPersonalMemory', { topic: '饮食禁忌', content: 'CANARY_FOREIGN', scope: 'topic' })
  const past = (chat: ChatService, conversation: string, text: string) => chat.message(conversation, { senderContactId: chat.human().id, origin: 'human', text, mentions: [], resources: [], actionIds: [], turnId: null })
  const earlier = transaction(f.db, () => past(f.owner, f.own.conversation.id, '在饭店要避开甲壳类。'))
  const withdrawn = transaction(f.db, () => past(f.owner, f.own.conversation.id, 'CANARY_WITHDRAWN'))
  transaction(f.db, () => past(f.other, f.peer.conversation.id, 'CANARY_FOREIGN'))
  f.db.prepare('INSERT INTO chat_message_retractions VALUES(?,?,?)').run(withdrawn.id, f.owner.c.actor.id, new Date().toISOString())
  const current = transaction(f.db, () => past(f.owner, f.own.conversation.id, '晚饭能点龙虾么？'))
  const dialogue = ownerRecallCandidates(f.owner, f.own.conversation.id, current.sequence, [current.id], current.text!)
  expect(dialogue.map(message=>message.id)).toContain(earlier.id)
  expect(dialogue.map(message=>message.id)).not.toContain(current.id)
  expect(JSON.stringify(dialogue)).not.toMatch(/CANARY_(?:WITHDRAWN|FOREIGN)/)
  expect(dialogue.length).toBeLessThanOrEqual(24)
  const explicit = transaction(f.db, () => {
    for (let i=0;i<321;i++) past(f.owner, f.own.conversation.id, `普通讨论${i}`)
    const reply = past(f.owner, f.own.conversation.id, '那如果换一家呢？')
    linkMessageReply(f.owner, reply.id, earlier.id)
    return reply
  })
  const replyCandidates = ownerRecallCandidates(f.owner, f.own.conversation.id, explicit.sequence, [explicit.id], explicit.text!)
  expect(replyCandidates[0]?.id).toBe(earlier.id)
  expect(replyCandidates.length).toBeLessThanOrEqual(24)
  const candidates = personalMemoryCandidates(f.owner, f.own.agent, f.own.conversation, current.text!)
  expect(candidates.map(record=>record.id)).toContain(allergy.id)
  expect(candidates.map(record=>record.id)).not.toContain(foreign.id)
  expect(JSON.stringify(candidates)).not.toMatch(/CANARY_FOREIGN|CANARY_UNRELATED|对甲壳类过敏|请叫我老师/)
  const selected = personalMemoryContext(f.owner, f.own.agent, f.own.conversation, current.text!, [allergy.id])
  expect(selected.records.map(record=>record.id)).toEqual([address.id, allergy.id])
  expect(selected.records.map(record=>record.id)).not.toContain(unrelated.id)
  f.call(f.owner, 'decidePersonalMemory', { expectedVersion: allergy.version, decision: 'revoke' }, allergy.id)
  expect(personalMemoryContext(f.owner, f.own.agent, f.own.conversation, current.text!, [allergy.id]).records.map(record=>record.id)).toEqual([address.id])
  expect(personalMemoryCandidates(f.owner, f.own.agent, f.own.conversation, current.text!).map(record=>record.id)).not.toContain(allergy.id)
})

it('keeps distant nonlexical memories discoverable and reads selected current IDs without unrelated bodies', async () => {
  const f=await fixture()
  const memory=f.call(f.owner,'createPersonalMemory',{topic:'饮食禁忌',content:'对甲壳类过敏 ARCHIVED_FACT',scope:'topic'})
  f.db.prepare('UPDATE personal_memories SET updated_at=? WHERE id=?').run('2020-01-01T00:00:00.000Z',memory.id)
  for(let n=0;n<40;n++)f.call(f.owner,'createPersonalMemory',{topic:`旧设备偏好 ${n}`,content:`UNRELATED_BODY_${n}`,scope:'topic'})
  const foreign=f.call(f.other,'createPersonalMemory',{topic:'饮食禁忌',content:'FOREIGN_BODY',scope:'topic'})
  const query='晚上要不要吃龙虾？'
  const candidates=personalMemoryCandidates(f.owner,f.own.agent,f.own.conversation,query)
  expect(candidates.map(candidate=>candidate.id)).toContain(memory.id)
  expect(candidates).toHaveLength(41)
  expect(JSON.stringify(candidates)).not.toMatch(/ARCHIVED_FACT|UNRELATED_BODY|FOREIGN_BODY/)
  const selection=personalMemoryContext(f.owner,f.own.agent,f.own.conversation,query,[memory.id])
  expect(selection.records.map(record=>record.id)).toEqual([memory.id])
  const search=f.own.read({kind:'search_memories',query})
  expect(search.sources.map(source=>source.id)).toContain(memory.id)
  expect(search.data).toMatchObject({nextOffset:expect.any(Number),limited:true})
  const next=f.own.read({kind:'search_memories',query,offset:(search.data as {nextOffset:number}).nextOffset})
  expect(next.sources.every(source=>!search.sources.some(prior=>prior.id===source.id))).toBe(true)
  const chosen=f.own.read({kind:'search_memories',query,ids:[memory.id,foreign.id]})
  expect(chosen.sources.map(source=>source.id)).toEqual([memory.id])
  expect(JSON.stringify(chosen.data)).not.toMatch(/UNRELATED_BODY|FOREIGN_BODY/)
  expect(f.own.current(chosen)).toBe(true)
  f.call(f.owner,'decidePersonalMemory',{expectedVersion:memory.version,decision:'revoke'},memory.id)
  expect(f.own.current(chosen)).toBe(false)
  expect(f.own.read({kind:'search_memories',query,ids:[memory.id]}).sources).toHaveLength(0)
})

it('keeps unlabelled facts out of classifier headers but finds them by an explicit nonlexical memory read', async () => {
  const f=await fixture()
  const fact='我对甲壳类过敏'
  const memory=f.call(f.owner,'createPersonalMemory',{topic:fact,content:fact,scope:'general'})
  const query='晚餐能点龙虾吗？'
  expect(personalMemoryCandidates(f.owner,f.own.agent,f.own.conversation,query).map(candidate=>candidate.id)).not.toContain(memory.id)
  const result=f.own.read({kind:'search_memories',query})
  expect(result.data).toMatchObject({selection:'semantic_candidates'})
  expect(result.sources.map(source=>source.id)).toContain(memory.id)
  expect(JSON.stringify(result.data)).toContain(fact)
  expect(f.own.current(result)).toBe(true)
})

it('pages current owner memories beyond the former scan window with long details intact', async () => {
  const f = await fixture()
  const target = f.call(f.owner, 'createAssistantMemory', {
    scope:'personal', subjectId:null, type:'note', topic:'仪器校准笔记', summary:'历史校准记录',
    detail:'校'.repeat(700)+'DETAIL_TAIL', payload:{type:'note',text:'保留原始校准条件'},
  })
  f.db.prepare('UPDATE assistant_memories SET updated_at=? WHERE id=?').run('2025-01-01T00:00:00.000Z',target.id)
  const insert = f.db.prepare(`INSERT INTO assistant_memories
    (id,owner_id,scope,type,topic,status,origin,source_kind,summary,payload_json,version,created_at,updated_at)
    VALUES(?,?,'personal','note',?,'confirmed','explicit','manual','合成记录',?,1,?,?)`)
  const filler = JSON.stringify({type:'note',text:'合成填充记录'})
  transaction(f.db,()=>{
    for(let index=0;index<430;index++){
      const date = index<420?'2026-01-01T00:00:00.000Z':'2024-01-01T00:00:00.000Z'
      insert.run(`memory_synthetic_${index}`,f.owner.c.actor.id,`填充记录 ${index}`,filler,date,date)
    }
  })
  const page = f.own.read({kind:'search_memories',query:'',offset:416})
  expect(page.sources.map(source=>source.id)).toContain(target.id)
  expect(JSON.stringify(page.data)).toContain('DETAIL_TAIL')
  expect(page.data).toMatchObject({offset:416,nextOffset:424,limited:true})
  expect(f.own.current(page)).toBe(true)
  const next=f.own.read({kind:'search_memories',query:'',offset:424})
  expect(next.sources.some(source=>page.sources.some(previous=>source.id===previous.id))).toBe(false)
  expect(f.peer.read({kind:'search_memories',query:'',ids:[target.id]}).sources).toHaveLength(0)
  const selected=f.own.read({kind:'search_memories',query:'仪器标准化',ids:[target.id]})
  expect(JSON.stringify(selected.data)).toContain('DETAIL_TAIL')
  expect(f.own.current(selected)).toBe(true)
  const record = { ...(selected.data as { records: object[] }).records[0], detail: `${'校'.repeat(600)}…` }
  const sources = [{ kind: 'memory', id: target.id, version: target.version, fingerprint: hash(JSON.stringify(record)) }]
  const data = { state: 'available', records: [record], limited: true, selection: 'semantic_candidates' }
  const legacy = { request: { kind: 'search_memories' as const, query: '仪器标准化' }, data, sources, fingerprint: hash(JSON.stringify({ data, sources })) }
  expect(f.own.current(legacy)).toBe(true)
  f.call(f.owner, 'decideAssistantMemory', { expectedVersion: target.version, decision: 'revoke' }, target.id)
  expect(f.own.current(legacy)).toBe(false)
})

it('makes progress past an oversized memory under the result byte budget', async () => {
  const f = await fixture()
  const records = Array.from({length:5}, (_,index) => f.call(f.owner, 'createAssistantMemory', {
    scope:'personal',subjectId:null,type:'note',topic:`长记录 ${index}`,
    summary:'\u0001'.repeat(300),detail:'校'.repeat(4000),payload:{type:'note',text:'验'.repeat(2000)},
    source:{kind:'manual',id:null,version:null,label:'\u0001'.repeat(1000)},
  }))
  const ids=records.map(record=>record.id)
  const first=f.own.read({kind:'search_memories',query:'',ids})
  const data=first.data as {records:object[];nextOffset:number}
  expect(first.sources[0]?.id).toBe(ids[0])
  expect(data.records[0]).toMatchObject({id:ids[0],detailOmitted:true,payloadOmitted:true})
  expect(data.nextOffset).toBeGreaterThan(0)
  expect(data.nextOffset).toBeLessThan(ids.length)
  expect(first.sources).toHaveLength(data.nextOffset)
  expect(Buffer.byteLength(JSON.stringify(data.records),'utf8')).toBeLessThanOrEqual(8600)
  expect(f.own.current(first)).toBe(true)
  const next=f.own.read({kind:'search_memories',query:'',ids,offset:data.nextOffset})
  expect(next.sources[0]?.id).toBe(ids[data.nextOffset])
})

it('supplies bound library candidates for paraphrases and fences withdrawn or unbound passages', async () => {
  const f = await fixture()
  const library = new ResearchLibraryService(f.db, f.owner.c.actor, f.owner.config.blobRoot)
  const request = (body: unknown, id?: string) => ({ body, params: (id ? { id } : {}) as Record<string, string>, query: {}, headers: { 'Idempotency-Key': randomUUID() } })
  const collection = (name: string) => (library.run('createResearchCollection', request({ name, scope: 'owner_private', taskIds: [] })) as { data: { id: string; version: number } }).data
  const bound = collection('Bound synthetic collection'), ignored = collection('Unbound synthetic collection')
  const upload = async (target: typeof bound, text: string) => {
    const body = { expectedCollectionVersion: target.version, filename: 'technique.txt', mediaType: 'text/plain', contentBase64: Buffer.from(text).toString('base64') }
    return (library.run('importResearchFile', request(body, target.id), await parseResearchImport(body)) as {data: {id: string; version: number}}).data
  }
  const file = await upload(bound, 'Raman calibration reference BOUND_CANARY')
  await upload(ignored, 'Raman calibration reference UNBOUND_CANARY')
  library.run('bindAgentResearchCollections', request({ expectedVersion: 1, collectionIds: [bound.id] }, f.own.agent.id))
  const search = { kind: 'search_library' as const, query: '光谱仪器的标准化办法' }
  const result = f.own.read(search)
  expect(JSON.stringify(result.data)).toContain('BOUND_CANARY')
  expect(JSON.stringify(result.data)).not.toContain('UNBOUND_CANARY')
  expect(result.sources[0]).toMatchObject({ kind: 'library_excerpt', citation: { sourceId: file.id, pageNumber: 1 } })
  expect(f.own.current(result)).toBe(true)
  expect(f.peer.read(search).sources).toHaveLength(0)
  library.run('bindAgentResearchCollections', request({ expectedVersion: 2, collectionIds: [] }, f.own.agent.id))
  expect(f.own.current(result)).toBe(false)
  library.run('bindAgentResearchCollections', request({ expectedVersion: 3, collectionIds: [bound.id] }, f.own.agent.id))
  const current = f.own.read(search)
  expect(f.own.current(current)).toBe(true)
  library.run('withdrawResearchFile', request({ expectedVersion: file.version }, file.id))
  expect(f.own.current(current)).toBe(false)
  expect(f.own.read(search).sources).toHaveLength(0)
})

it('pages passages across bound files and keeps exact citations from earlier retrievals', async () => {
  const f = await fixture()
  const library = new ResearchLibraryService(f.db, f.owner.c.actor, f.owner.config.blobRoot)
  const request = (body: unknown, id?: string) => ({ body, params: (id ? { id } : {}) as Record<string, string>, query: {}, headers: { 'Idempotency-Key': randomUUID() } })
  const collection = (name: string) => (library.run('createResearchCollection', request({ name, scope: 'owner_private', taskIds: [] })) as { data: { id: string } }).data
  const bound = collection('Synthetic older and newer reports'), others = collection('Other bound reports')
  const upload = (collectionId: string, filename: string, ...texts: string[]) => {
    const body = { expectedCollectionVersion: library.collection(collectionId).version, filename, mediaType: 'text/plain', contentBase64: Buffer.from(texts.join('\n')).toString('base64') }
    const pages = texts.map((text, index) => ({ pageNumber: index + 1, text }))
    return (library.run('importResearchFile', request(body, collectionId), { pages, extraction: 'text_extracted', reason: null }) as {data: {id: string; version: number}}).data
  }
  const target = upload(bound.id, 'archive-z900.txt', `由评委答复 SYNTHETIC_OLDER_SOURCE${'x'.repeat(1500)}`, 'SECOND_PAGE_CANARY')
  for(let i=0;i<13;i++) upload(bound.id, `synthetic-${i}.txt`, `普通记录 ${i}`)
  upload(others.id, 'other-source.txt', 'SECOND_COLLECTION_CANARY')
  const binding = (library.run('bindAgentResearchCollections', request({ expectedVersion: 1, collectionIds: [bound.id, others.id] }, f.own.agent.id)) as {data: { version: number }}).data

  const broad = { kind: 'search_library' as const, query: '多久才能收到消息' }
  const first = f.own.read(broad)
  expect(JSON.stringify(first.data)).toContain('SECOND_COLLECTION_CANARY')
  expect(first.sources.some(ref => ref.citation?.sourceId === target.id)).toBe(false)
  const nextOffset = (first.data as {nextOffset: number}).nextOffset
  expect(nextOffset).toBeGreaterThan(0)
  const second = f.own.read({ ...broad, offset: nextOffset })
  expect(second.sources.every(source => !first.sources.some(prior => source.id === prior.id))).toBe(true)
  expect(second.sources.map(ref => ref.citation?.sourceId)).toContain(target.id)
  expect(f.own.current(second)).toBe(true)

  const named = { kind: 'search_library' as const, query: 'archive-z900' }
  expect(f.own.read(named).sources[0]?.citation?.sourceId).toBe(target.id)
  const record = library.excerpt(target.id, target.version, 1, 0, 1200)
  const sources = [{ kind: 'library_excerpt', id: `${target.id}:1:0:1200`, version: target.version, bindingVersion: binding.version, citation: record.citation, fingerprint: hash(JSON.stringify(record)) }]
  const data = { state: 'available', records: [record], selection: 'semantic_candidates', limited: true }
  const legacy = { request: named, data, sources, fingerprint: hash(JSON.stringify({ data, sources })) }
  expect(f.own.current(legacy)).toBe(true)
  library.run('withdrawResearchFile', request({ expectedVersion: target.version }, target.id))
  expect(f.own.current(second)).toBe(false)
  expect(f.own.current(legacy)).toBe(false)
  expect(f.own.read(named).sources.some(ref => ref.citation?.sourceId === target.id)).toBe(false)
})

it('reports a ready personal to-do as pending execution until the owner completes it', async () => {
  const f = await fixture()
  const todo = f.call(f.owner, 'createPersonalTodo', { title: '核对合成数据' })
  const read = { kind: 'read_task' as const, id: todo.id, scope: 'personal' as const }
  const result = f.own.read(read)
  expect(result.data).toMatchObject({ record: { status: 'ready', personalTodo: true, pendingExecution: true, statusMeaning: expect.stringContaining('未完成的待办，等待执行'), myActions: todo.allowedActions, myTask: true } })
  expect(f.own.read({ kind: 'search_tasks', query: '' }).data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: todo.id, pendingExecution: true })]) })
  expect(f.own.read({ kind: 'search_tasks', query: '待执行' }).data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: todo.id, pendingExecution: true })]) })
  expect(f.own.current(result)).toBe(true)
  f.call(f.owner, 'completePersonalTodo', { expectedVersion: todo.version }, todo.id)
  expect(f.own.current(result)).toBe(false)
  expect(f.own.read(read).data).toMatchObject({ record: { status: 'completed', statusMeaning: '已完成' } })
  expect(f.own.read(read).data).not.toHaveProperty('record.pendingExecution')
})

it('counts the full current owner inventory, orders by quadrant and deadline, and retrieves every page', async () => {
  const f = await fixture()
  const first = f.call(f.owner, 'createPersonalTodo', {title:'早期重要且紧急事项',quadrant:'urgent_important'})
  const second = f.call(f.owner, 'createPersonalTodo', {title:'稍晚重要且紧急事项',quadrant:'urgent_important'})
  f.call(f.owner, 'updatePersonalTodo', {expectedVersion:first.version,title:first.title,dueDate:'2030-01-01',notes:''},first.id)
  f.call(f.owner, 'updatePersonalTodo', {expectedVersion:second.version,title:second.title,dueDate:'2030-01-02',notes:''},second.id)
  for (let n=0;n<10;n++) f.call(f.owner, 'createPersonalTodo', {title:`普通待办${n}`,quadrant:'neither'})
  f.call(f.other,'createPersonalTodo',{title:'其他账号高优待办',quadrant:'urgent_important'})
  const result = f.own.read({kind:'search_tasks',query:''})
  expect(result.data).toMatchObject({state:'available',scope:'my_current_tasks',totalCount:12,returnedCount:8,offset:0,nextOffset:8,limited:true})
  expect(result.sources.slice(0,2).map(record=>record.id)).toEqual([first.id,second.id])
  expect(result.data).toMatchObject({records:expect.arrayContaining([expect.objectContaining({id:first.id,quadrant:'urgent_important',priorityDueDate:'2030-01-01'})])})
  const page2 = f.own.read({kind:'search_tasks',query:'',offset:8})
  expect(page2.data).toMatchObject({totalCount:12,returnedCount:4,nextOffset:null,limited:true})
  expect(new Set([...result.sources,...page2.sources].map(record=>record.id)).size).toBe(12)
  expect(f.own.current(result)).toBe(true)
  expect(f.own.current(page2)).toBe(true)
  f.call(f.owner, 'createPersonalTodo', {title:'后来新增的待办'})
  expect(f.own.current(result)).toBe(false)
  f.own.turn.status = 'succeeded'
  expect(f.own.current(result)).toBe(true)
  const firstCurrent = f.call(f.owner, 'personalWorkTask', null, first.id)
  f.call(f.owner, 'completePersonalTodo', {expectedVersion:firstCurrent.version}, first.id)
  expect(f.own.current(result)).toBe(false)
})

it('labels a shared lexical fragment as an approximate named task match', async () => {
  const f = await fixture()
  const candidate = f.call(f.owner, 'createPersonalTodo', {title:'浏览器插件归档'})
  const near = f.own.read({kind:'search_tasks',query:'短视频插件'})
  expect(near.data).toMatchObject({totalCount:1,exactMatchCount:0,approximateMatchCount:1,records:[expect.objectContaining({id:candidate.id,match:'approximate'})]})
  const matching = f.call(f.owner, 'createPersonalTodo', {title:'开发短视频插件'})
  expect(f.own.read({kind:'search_tasks',query:'短视频插件'}).data).toMatchObject({
    totalCount:2,exactMatchCount:1,approximateMatchCount:1,
    records:[expect.objectContaining({id:matching.id,match:'exact'}),expect.objectContaining({id:candidate.id,match:'approximate'})],
  })
})

it('scopes inventory counts and named candidates to authorized personal and lab work', async () => {
  const f = await fixture()
  const todo = f.call(f.owner, 'createPersonalTodo', {title:'合成个人检查'})
  const foreign = f.call(f.other, 'createPersonalTodo', {title:'另一个账号的合成检查'})
  const schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
  const draft = f.call(f.owner, 'createPlan', {
    labId:'lab_synthetic',goal:'课题组安排',unresolvedQuestions:[],
    proposedItems:['课题组工作甲','课题组工作乙'].map((title,index)=>({
      id:`item_${index}`,title,goal:title,deliverable:'报告',acceptanceCriteria:'核验结果',
      allocation:{kind:'self'},dependencies:index ? ['item_0'] : [],schedule,inputArtifactIds:[],budget:null,
    })),
  })
  f.call(f.owner, 'confirmPlan', {expectedVersion:draft.version}, draft.id)
  const inventory = {kind:'search_tasks',query:'',participation:'mine'} as const
  const personal = f.own.read({...inventory, scope:'personal'})
  expect(personal.data).toMatchObject({totalCount:1,countsByScope:{personal:1,lab:0},records:[{id:todo.id}]})
  const lab = f.own.read({...inventory, scope:'lab'})
  expect(lab.data).toMatchObject({totalCount:2,countsByScope:{personal:0,lab:2},records:[{scope:'lab'},{scope:'lab'}]})
  expect(lab.data).toMatchObject({records:expect.arrayContaining([
    expect.objectContaining({title:'课题组工作乙',dependenciesReady:false,statusMeaning:'已分配，前置事项尚未满足'}),
  ])})
  const actionable = f.own.read({...inventory,scope:'lab',participation:'actionable'})
  expect(actionable.data).toMatchObject({totalCount:1,records:[{title:'课题组工作甲'}]})
  expect(f.own.current(lab)).toBe(true)
  f.own.turn.status = 'succeeded'
  expect(f.own.current(lab)).toBe(true)
  const combined = f.own.read({...inventory,scope:'all'})
  expect(combined.data).toMatchObject({totalCount:3,countsByScope:{personal:1,lab:2}})
  expect(combined.sources.map(source=>source.id)).not.toContain(foreign.id)
  expect(f.peer.read({...inventory,scope:'lab'}).data).toMatchObject({totalCount:0,records:[]})
  const labCandidate = f.own.read({kind:'search_tasks',query:'合成个人检查',scope:'lab',recall:true})
  expect(labCandidate.data).toMatchObject({totalCount:0,records:[]})
  expect(labCandidate.sources.map(source=>source.id)).not.toContain(todo.id)
})

it('keeps semantic task candidates separate from hits and excludes other accounts', async () => {
  const f = await fixture()
  const cover = f.call(f.owner, 'createPersonalTodo', {title:'核对封面色样',quadrant:'urgent_important'})
  const sources = f.call(f.owner, 'createPersonalTodo', {title:'整理参考文献',quadrant:'important_not_urgent'})
  for(let index=0;index<11;index++) f.call(f.owner,'createPersonalTodo',{title:`校准显微镜 ${index}`})
  f.db.prepare("UPDATE personal_work_tasks SET updated_at='2025-01-01T00:00:00.000Z' WHERE id=?").run(cover.id)
  f.db.prepare("UPDATE personal_work_tasks SET updated_at='2025-01-02T00:00:00.000Z' WHERE id=?").run(sources.id)
  const foreign = f.call(f.other,'createPersonalTodo',{title:'检查书皮配色'})
  const lexical = f.own.read({kind:'search_tasks',query:'检查书皮配色'})
  expect(lexical.data).toMatchObject({records:[],totalCount:0})
  const query = {kind:'search_tasks' as const,query:'检查书皮配色',recall:true as const}
  const candidatePage = f.own.read(query)
  expect(candidatePage.data).toMatchObject({records:[],totalCount:0,exactMatchCount:0,approximateMatchCount:0,candidateNextOffset:12,
    semanticCandidates:expect.arrayContaining([expect.objectContaining({id:cover.id,quadrant:'urgent_important',myTask:true})])})
  const secondPage = f.own.read({...query,offset:12})
  expect(secondPage.data).toMatchObject({records:[],totalCount:0,candidateNextOffset:null})
  const candidateSources=[...candidatePage.sources,...secondPage.sources]
  expect(new Set(candidateSources.map(ref=>ref.id)).size).toBe(13)
  expect(candidateSources.some(ref=>ref.id===foreign.id)).toBe(false)
  const paperQuery = {kind:'search_tasks' as const,query:'汇总论文出处',recall:true as const}
  expect(f.own.read(paperQuery).data).toMatchObject({records:[],candidateNextOffset:12})
  expect(f.own.read({...paperQuery,offset:12}).data).toMatchObject({
    records:[],semanticCandidates:expect.arrayContaining([expect.objectContaining({id:sources.id})])})
  expect(f.own.read({kind:'search_tasks',query:cover.title}).data).toMatchObject({
    records:[expect.objectContaining({id:cover.id,match:'exact',quadrant:'urgent_important'})]})
  expect(f.own.current(candidatePage)).toBe(true)
  f.call(f.owner,'completePersonalTodo',{expectedVersion:cover.version},cover.id)
  expect(f.own.current(candidatePage)).toBe(false)
})

it('keeps previously saved task-search receipts current only while their original source remains readable and unchanged', async () => {
  const f = await fixture()
  const task = f.call(f.owner, 'createPersonalTodo', { title: '合成旧版查询任务' })
  // Match the original search projection and persisted digest from 1.0.39.
  const record = { id: task.id, scope: 'personal', title: task.title, status: task.status, version: task.version, summaryOnly: task.summaryOnly,
    updatedAt: task.updatedAt, goal: task.goal, notes: task.notes, dueDate: task.dueDate, personalTodo: task.personalTodo, owner: task.owner.displayName }
  const data = { state: 'available', records: [record], limited: false }
  const sources = [{ kind: 'personal_task', id: task.id, version: task.version, fingerprint: hash(JSON.stringify(record)) }]
  const saved = { request: { kind: 'search_tasks' as const, query: '' }, data, sources, fingerprint: hash(JSON.stringify({ data, sources })) }
  expect(f.own.current(saved)).toBe(true)
  const previousDetail = { state: 'available', record }
  const previousDetailSources = [{ kind: 'personal_task', id: task.id, version: task.version }]
  const savedDetail = { request: { kind: 'read_task' as const, id: task.id, scope: 'personal' as const }, data: previousDetail, sources: previousDetailSources, fingerprint: hash(JSON.stringify({ data: previousDetail, sources: previousDetailSources })) }
  expect(f.own.current(savedDetail)).toBe(true)
  expect(f.peer.current(saved)).toBe(false)
  f.call(f.owner, 'completePersonalTodo', { expectedVersion: task.version }, task.id)
  expect(f.own.current(saved)).toBe(false)
  expect(f.own.current(savedDetail)).toBe(false)
})

it('finds current personal and collaborative work ahead of newer closed tasks while retaining named historical lookups', async () => {
  const f = await fixture()
  const friendship = f.call(f.owner, 'requestContact', {}, f.other.human().id).relationship
  f.call(f.other, 'decideContactRequest', { expectedVersion: friendship.version, decision: 'accept' }, friendship.requestId)
  const todo = f.call(f.owner, 'createPersonalTodo', { title: '核对合成光谱数据', quadrant: 'important_not_urgent' })
  const draft = f.call(f.owner, 'createPersonalWorkTask', { title: '分析合成显微图像', goal: '协作者提交图像分析结果', contactIds: [f.other.human().id] })
  const active = f.call(f.owner, 'activatePersonalWorkTask', { expectedVersion: draft.version }, draft.id)
  const accepted = f.call(f.other, 'decidePersonalWorkTask', { expectedVersion: active.version, decision: 'accept' }, draft.id)
  f.call(f.other, 'submitPersonalWorkResult', { expectedVersion: accepted.version, text: '已提交合成图像分析结果' }, draft.id)
  const review = f.call(f.owner, 'personalWorkTask', null, draft.id)
  expect(review).toMatchObject({ status: 'awaiting_review', allowedActions: expect.arrayContaining(['review']) })
  f.db.prepare("UPDATE personal_work_tasks SET updated_at='2025-01-01T00:00:00.000Z' WHERE owner_id=?").run(f.owner.c.actor.id)

  const cancelled: { id: string }[] = []
  for (let n = 0; n < 10; n++) {
    const title = n === 0 ? '已取消的历史实验待办 EXACT_CANCELLED_CANARY' : `已取消的历史实验待办 ${n}`
    const item = f.call(f.owner, 'createPersonalTodo', { title })
    cancelled.push(f.call(f.owner, 'cancelPersonalWorkTask', { expectedVersion: item.version }, item.id))
  }
  const completed = f.call(f.owner, 'createPersonalTodo', { title: '历史已完成校准事项' })
  f.call(f.owner, 'completePersonalTodo', { expectedVersion: completed.version }, completed.id)
  const foreign = f.call(f.other, 'createPersonalTodo', { title: '仅另一账号可见的待办' })

  const workbench = f.call(f.owner, 'workbench')
  expect(workbench).toEqual(expect.arrayContaining([
    expect.objectContaining({ taskId: todo.id, status: 'ready' }),
    expect.objectContaining({ taskId: review.id, status: 'awaiting_review', category: 'awaiting_me', allowedActions: expect.arrayContaining(['review']) }),
  ]))
  const broad = f.own.read({ kind: 'search_tasks', query: '' })
  expect(broad.data).toMatchObject({ records: expect.arrayContaining([
    expect.objectContaining({ id: todo.id, status: 'ready', pendingExecution: true, myTask: true }),
    expect.objectContaining({ id: review.id, status: 'awaiting_review', myTask: true, myActions: expect.arrayContaining(['review']) }),
  ]) })
  expect(broad.sources.some(source => source.id === foreign.id)).toBe(false)
  expect(broad.sources.some(source => cancelled.some(item => item.id === source.id))).toBe(false)
  expect(f.own.current(broad)).toBe(true)
  expect(f.own.read({ kind: 'search_tasks', query: '待验收' }).sources.some(source => source.id === review.id)).toBe(true)
  expect(f.own.read({ kind: 'search_tasks', query: '待执行' }).sources.some(source => source.id === todo.id)).toBe(true)
  const unrelated = f.own.read({ kind: 'search_tasks', query: '短视频插件' })
  expect(unrelated.data).toMatchObject({ records: [] })
  expect(unrelated.sources).toEqual([])
  const historical = f.own.read({ kind: 'search_tasks', query: 'EXACT_CANCELLED_CANARY' })
  const cancelledId = cancelled[0]!.id
  expect(historical.data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: cancelledId, status: 'cancelled' })]) })
  expect(f.own.read({ kind: 'read_task', scope: 'personal', id: cancelledId }).data).toMatchObject({ record: { id: cancelledId, status: 'cancelled' } })
  expect(f.peer.read({ kind: 'read_task', scope: 'personal', id: todo.id }).data).toEqual({ state: 'unavailable' })
  expect(f.peer.read({ kind: 'read_task', scope: 'personal', id: review.id }).data).toMatchObject({ record: { id: review.id, status: 'awaiting_review' } })
  expect(f.own.read({ kind: 'read_task', scope: 'personal', id: review.id }).data).toMatchObject({ record: { myActions: expect.arrayContaining(['review']) } })
  expect(f.peer.read({ kind: 'read_task', scope: 'personal', id: review.id }).data).toMatchObject({ record: { myActions: expect.not.arrayContaining(['review']) } })
  const peerSearch = f.peer.read({ kind: 'search_tasks', query: '' })
  expect(peerSearch.data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ id: review.id, status: 'awaiting_review', myActions: expect.not.arrayContaining(['review']) })]) })
  expect(peerSearch.sources.some(source => source.id === todo.id)).toBe(false)
  const actionable = {kind:'search_tasks',query:'',scope:'personal',participation:'actionable'} as const
  expect(f.own.read(actionable).sources.some(source=>source.id === review.id)).toBe(true)
  expect(f.peer.read(actionable).sources.some(source=>source.id === review.id)).toBe(false)
  expect(f.peer.current(peerSearch)).toBe(true)
  expect(f.call(f.other, 'personalWorkTask', null, review.id).allowedActions).not.toContain('review')
  const relationship = f.call(f.owner, 'chatContact', null, f.other.human().id).relationship
  f.call(f.owner, 'revokeContact', { expectedVersion: relationship.version }, f.other.human().id)
  expect(f.peer.current(peerSearch)).toBe(false)
  expect(f.peer.read({ kind: 'read_task', scope: 'personal', id: review.id }).data).toEqual({ state: 'unavailable' })
  f.call(f.owner, 'reviewPersonalWorkResult', { expectedVersion: review.version, deliverableId: review.result.deliverableId, decision: 'accept' }, review.id)
  expect(f.own.current(broad)).toBe(false)
})

it('uses task, plan, chain and delivery authorities with summary and revocation boundaries', async () => {
  const f = await fixture(), schedule = { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null }
  const draft = f.call(f.owner, 'createPlan', {
    labId: 'lab_synthetic', goal: 'Private Raman plan', unresolvedQuestions: [], proposedItems: [{ id: 'item_1', title: 'Raman task', goal: 'PRIVATE_GOAL_CANARY', deliverable: 'Raman report', acceptanceCriteria: 'Check result', allocation: { kind: 'claim', audience: 'lab_members', summary: 'Visible Raman summary' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }],
  })
  const confirmed = f.call(f.owner, 'confirmPlan', { expectedVersion: draft.version }, draft.id)
  const taskId = String(f.db.prepare('SELECT id FROM tasks WHERE plan_id=?').get(draft.id)!.id)
  const plan = f.own.read({ kind: 'read_plan', id: draft.id })
  expect(JSON.stringify(plan.data)).toContain('Private Raman plan')
  const planSearch = f.own.read({ kind: 'search_tasks', query: 'Private Raman plan' })
  expect(planSearch.sources.some(source => source.kind === 'plan' && source.id === draft.id)).toBe(true)
  expect(f.own.current(planSearch)).toBe(true)
  expect(f.peer.read({ kind: 'read_plan', id: draft.id }).data).toEqual({ state: 'unavailable' })
  const summary = f.peer.read({ kind: 'read_task', id: taskId, scope: 'lab' })
  expect(JSON.stringify(summary.data)).toContain('Visible Raman summary')
  expect(JSON.stringify(summary.data)).not.toContain('PRIVATE_GOAL_CANARY')
  expect(f.peer.read({ kind: 'read_deliveries', id: taskId, scope: 'lab' }).data).toEqual({ state: 'unavailable' })
  const chainId = String(f.db.prepare('SELECT id FROM task_chains WHERE unit_id=?').get(draft.id)!.id)
  const chain = f.own.read({ kind: 'read_task_chain', id: chainId })
  expect(JSON.stringify(chain.data)).toContain('Raman task')
  expect(f.own.read({ kind: 'read_task_chain', id: chainId, scope: 'personal' }).data).toEqual({state:'unavailable'})
  expect(f.own.read({ kind: 'search_task_chains', query:'Raman', scope:'personal' }).sources.map(source=>source.id)).not.toContain(chainId)
  expect(JSON.stringify(f.peer.read({ kind: 'read_task_chain', id: chainId }).data)).not.toContain('Private Raman plan')
  f.db.prepare("INSERT INTO task_access VALUES (?,'member_B','revoked') ON CONFLICT(task_id,member_id) DO UPDATE SET access='revoked'").run(taskId)
  expect(f.peer.current(summary)).toBe(false)
  const selfPlan = f.call(f.owner, 'createPlan', {
    labId: 'lab_synthetic', goal: 'Lab delivery plan', unresolvedQuestions: [], proposedItems: [{ id: 'delivery_item', title: 'Lab delivery task', goal: 'Deliver report', deliverable: 'Report', acceptanceCriteria: 'Review result', allocation: { kind: 'self' }, dependencies: [], schedule, inputArtifactIds: [], budget: null }],
  })
  f.call(f.owner, 'confirmPlan', { expectedVersion: selfPlan.version }, selfPlan.id)
  const planProjection = vi.spyOn(f.owner.c,'plan')
  expect(f.own.read({kind:'search_tasks',query:'Private Raman'}).sources.some(source=>source.id===draft.id)).toBe(true)
  expect(planProjection.mock.calls.map(([id])=>id)).not.toContain(selfPlan.id)
  planProjection.mockRestore()
  const labTask = f.db.prepare('SELECT id,version FROM tasks WHERE plan_id=?').get(selfPlan.id)!
  const started = f.call(f.owner, 'start', { expectedVersion: labTask.version }, String(labTask.id))
  const labDelivery = f.call(f.owner, 'submit', { expectedVersion: started.version, summary: 'LAB_DELIVERY_CANARY', artifactRefs: [], sources: [] }, started.id)
  const beforeReview = f.own.read({ kind: 'read_deliveries', id: started.id, scope: 'lab' })
  expect(JSON.stringify(beforeReview.data)).toContain('LAB_DELIVERY_CANARY')
  const currentTask = f.owner.c.task(started.id)
  f.call(f.owner, 'review', { expectedVersion: labDelivery.version, expectedTaskVersion: currentTask.version, revision: labDelivery.revision, decision: 'accepted', comment: 'LAB_REVIEW_CANARY' }, labDelivery.id)
  expect(f.own.current(beforeReview)).toBe(false)
  expect(JSON.stringify(f.own.read({ kind: 'read_deliveries', id: started.id, scope: 'lab' }).data)).toContain('LAB_REVIEW_CANARY')
  const work = f.call(f.owner, 'createPersonalWorkTask', { title: 'Local Raman report', goal: 'Deliver local result', contactIds: [] })
  const active = f.call(f.owner, 'activatePersonalWorkTask', { expectedVersion: work.version }, work.id)
  const submitted = f.call(f.owner, 'submitPersonalWorkResult', { expectedVersion: active.version, text: 'DELIVERY_CANARY' }, work.id)
  const delivery = f.own.read({ kind: 'read_deliveries', id: work.id, scope: 'personal' })
  expect(JSON.stringify(delivery.data)).toContain('DELIVERY_CANARY')
  expect(f.peer.read({ kind: 'read_task', id: work.id, scope: 'personal' }).data).toEqual({ state: 'unavailable' })
  f.call(f.owner, 'reviewPersonalWorkResult', { expectedVersion: submitted.version, deliverableId: submitted.result.deliverableId, decision: 'accept' }, work.id)
  expect(f.own.current(delivery)).toBe(false)
  expect(JSON.stringify(f.own.read({ kind: 'read_deliveries', id: work.id, scope: 'personal' }).data)).toContain('"accepted":true')
  expect(confirmed).toBeDefined()
})
