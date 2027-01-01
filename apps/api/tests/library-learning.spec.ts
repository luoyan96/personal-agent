import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routes, type LearnedSkill, type LearnedSkillSummary, type LearningDocument, type LearningSource, type RouteName } from '@research-agent-platform/contracts'
import { provisionTestAccounts } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import type { ModelCall } from '../src/execution-worker.js'
import { learnedGuidance, workbenchLearnedGuidance } from '../src/learned-skill-context.js'
import { getActiveLearnedSkill, learnedSkillCategoryKey, listActiveLearnedSkills } from '../src/library-learning.js'
import { LibraryLearningWorker } from '../src/library-learning-worker.js'
import { createServer } from '../src/server.js'

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const password = 'synthetic-library-account'
const apiKey = 'synthetic-learning-personal-key'
const owner = 'member_A'
const file = (id: string, relativePath: string, text: string) => ({
  id, relativePath, text, revision:createHash('sha256').update(text).digest('hex'),
})
const result = (value: unknown) => ({ text:JSON.stringify(value),failure:null,inputTokens:100,outputTokens:100,elapsedMs:1 })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise,resolve }
}
const calibration = 'Record both reference readings before adjusting the instrument.'
const repeatCalibration = 'Compare readings after adjustment and retain the previous reference.'
const review = 'Assign a reviewer and log their disposition in the review note.'
const fragment = (title: string, excerpt: string) => ({
  sourceRole:'instructions',title, description:`Method for ${title.toLowerCase()}`, appliesWhen:`The task requires ${title.toLowerCase()}`,
  guidelines:[excerpt], examples:[{ input:'An item is ready.', output:'Apply the documented review step.' }],
  references:[{ title:'Source method', text:excerpt }], evidence:excerpt,
})

async function setup() {
  const dir = mkdtempSync(join(tmpdir(),'rap-library-learning-'))
  cleanup.push(() => rmSync(dir,{ recursive:true,force:true }))
  const master = join(dir,'master.key')
  writeFileSync(master,randomBytes(32).toString('hex'),{ mode:0o600 })
  const config = readConfig({
    NODE_ENV:'test', DATABASE_PATH:join(dir,'db.sqlite'), BLOB_ROOT:join(dir,'blobs'),
    APP_ORIGIN:'http://127.0.0.1:4317', B3_AI_ENABLED:'1', LAB_CREDENTIAL_KEY_FILE:master,
  })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath,true)
  cleanup.push(() => db.close())
  migrate(db)
  seed(db,'test')
  await provisionTestAccounts(db,'test',['A','B'].map(label => ({
    memberId:`member_${label}`, username:`synthetic_${label}`, password,
  })))
  const server = createServer(config)
  const baseUrl = await server.listen({ host:'127.0.0.1',port:0 })
  cleanup.push(() => server.close())
  async function raw(path: string, method = 'GET', body?: unknown, headers: Record<string,string> = {}) {
    return fetch(baseUrl+path,{
      method, headers:{ origin:config.origin,...(method === 'GET' ? {} : { 'content-type':'application/json' }),...headers },
      ...(method === 'GET' ? {} : { body:JSON.stringify(body) }),
    })
  }
  const clients = await Promise.all(['A','B'].map(async label => {
    const response = await raw(routes.login.path,'POST',{ username:`synthetic_${label}`,password })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    await response.text()
    const session = await raw(routes.session.path,'GET',undefined,{ cookie })
    return { cookie,'x-csrf-token':(await session.json()).data.csrfToken as string }
  }))
  async function call<T = LearningSource>(name: RouteName, body?: unknown, id?: string, actor = 0, key = randomUUID() as string) {
    const route = routes[name]
    const response = await raw(route.path.replace('{id}',id??''),route.method,body,{
      ...clients[actor],'idempotency-key':key,
    })
    const json = await response.json() as { data:T; error?: {code:string} }
    return { status:response.status, ...json }
  }
  async function configureModel() {
    const created = await call('createPersonalModel',{ name:'Synthetic owner model',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey })
    expect(created.status).toBe(201)
  }
  return { db, config, raw, call, configureModel, clients, sourceId:randomUUID() }
}

describe('private folder learning over local HTTP', { timeout:20_000 }, () => {
  it('merges equivalent methods across authorized directories and restores only valid evidence', async () => {
    const s = await setup()
    await s.configureModel()
    const first = s.sourceId, second = randomUUID(), variant = randomUUID()
    const scope = 'Calibrating instruments before a reading.'
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,async input=>{
      if (input.system.startsWith('Group reusable methods')) return result({matches:[0]})
      const { excerpt } = JSON.parse(input.prompt)
      return result({sourceKind:'guidance',skills:[{
        ...fragment(excerpt===calibration ? 'Reference adjustment' : 'Baseline verification',excerpt),
        appliesWhen:excerpt===review ? 'Checking an editorial change.' : scope,
      }]})
    })
    for (const [index, source, text] of [[1,first,calibration],[2,second,repeatCalibration],[3,variant,review]] as const) {
      expect((await s.call('syncLearningSource',{expectedVersion:0,name:`Directory ${index}`,removeIds:[],
        upserts:[file(`record_${index}`,`notes/ref_${index}.md`,text)]},source)).status).toBe(200)
      expect(await worker.tick()).toBe(true)
    }
    const methods = (await s.call<LearnedSkillSummary[]>('learnedSkills')).data
    expect(methods).toHaveLength(2)
    const merged = methods.find(method=>method.appliesWhen===scope)!
    expect(merged.sourceIds).toEqual(expect.arrayContaining([first,second]))
    const initial = (await s.call<LearnedSkill>('learnedSkill',undefined,merged.id)).data
    expect(initial.sources.map(source=>source.sourceId ?? initial.sourceId).sort()).toEqual([first,second].sort())
    expect(initial.guidelines).toEqual([repeatCalibration,calibration])
    const amendment = {title:'Confirm both baseline readings',description:'Retain the calibration baseline.',appliesWhen:scope,
      guidelines:['Save the prior reference and compare both readings.']}
    const correct = await s.call<LearnedSkillSummary>('correctLearnedSkill',{expectedVersion:merged.version,correction:amendment},merged.id)
    expect(correct.status).toBe(200)
    expect(getActiveLearnedSkill(s.db,owner,merged.id,merged.version)).toBeUndefined()
    expect(getActiveLearnedSkill(s.db,owner,merged.id,correct.data.version)?.guidelines).toEqual(amendment.guidelines)
    expect((await s.call('learnedSkillRevisions',undefined,merged.id,1)).status).toBe(404)
    const disable = await s.call<LearnedSkillSummary>('setLearnedSkillEnabled',{expectedVersion:correct.data.version,enabled:false},merged.id)
    const restore = await s.call<LearnedSkillSummary>('restoreLearnedSkill',{expectedVersion:disable.data.version,revision:merged.version},merged.id)
    expect(restore.data.enabled).toBe(false)
    expect((await s.call<LearnedSkill>('learnedSkill',undefined,merged.id)).data.guidelines).toEqual(initial.guidelines)
    expect((await s.call('revokeLearningSource',{expectedVersion:1},first)).status).toBe(200)
    const remaining = (await s.call<LearnedSkill>('learnedSkill',undefined,merged.id)).data
    expect(remaining).toMatchObject({sourceId:second,enabled:false,guidelines:[repeatCalibration]})
    expect((await s.call('restoreLearnedSkill',{expectedVersion:remaining.version,revision:merged.version},merged.id)).status).toBe(409)
    expect((await s.call<LearnedSkillSummary[]>('learnedSkills',undefined,undefined,1)).data).toEqual([])
  })

  it('indexes byte-identical originals once and keeps authorized aliases after revocation', async () => {
    const s = await setup()
    await s.configureModel()
    const aliasSource = randomUUID()
    const primary = { ...file('a','protocol/replication.md',calibration),originalDigest:'c'.repeat(64) }
    const alias = { ...primary,id:'b',relativePath:'notes/copy.md' }
    const sync = (sourceId: string, upserts: (typeof primary)[], expectedVersion = 0) =>
      s.call('syncLearningSource',{expectedVersion,name:sourceId,upserts,removeIds:[]},sourceId)
    await sync(s.sourceId,[primary])
    const copy = await sync(aliasSource,[alias])
    expect(copy.data).toMatchObject({ fileCount:1,pendingCount:1 })
    expect((await s.call('learningDocuments',undefined,aliasSource,1)).status).toBe(404)
    const search = async (sourceId: string, query: string) => {
      const response = await s.raw(routes.learningDocuments.path.replace('{id}',sourceId)+'?query='+encodeURIComponent(query),
        'GET',undefined,s.clients[0])
      expect(response.status).toBe(200)
      return (await response.json()).data as LearningDocument[]
    }
    const [first] = await search(s.sourceId,'Where are the readings?')
    expect(first).toMatchObject({
      liveSourceCount:2,
      references:[
        { sourceId:s.sourceId,relativePath:primary.relativePath,latest:true },
        { sourceId:aliasSource,relativePath:alias.relativePath,latest:true },
      ],
    })
    expect((await search(aliasSource,'notes/copy'))[0]?.id).toBe(first?.id)
    const call = vi.fn<ModelCall>(async () => result({ sourceKind:'guidance',skills:[fragment('Instrument calibration',calibration)] }))
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(1)
    expect((await s.call('learningSource',undefined,aliasSource)).data).toMatchObject({ processedCount:1,skillCount:1 })
    const [skill] = listActiveLearnedSkills(s.db,owner)
    expect((await s.call('revokeLearningSource',{ expectedVersion:1 },s.sourceId)).status).toBe(200)
    expect((await s.call('learningDocuments',undefined,s.sourceId)).status).toBe(404)
    const [survivor] = await search(aliasSource,'readings')
    expect(survivor).toMatchObject({id:first?.id,liveSourceCount:1,references:[{ sourceId:aliasSource,relativePath:alias.relativePath }]})
    expect(await worker.tick()).toBe(false)
    expect(getActiveLearnedSkill(s.db,owner,skill!.id,skill!.version)).toBeUndefined()
    const [promoted] = listActiveLearnedSkills(s.db,owner)
    expect(promoted).toMatchObject({id:skill?.id,sourceId:aliasSource})
    expect(getActiveLearnedSkill(s.db,owner,promoted!.id,promoted!.version)?.sources[0])
      .toMatchObject({relativePath:alias.relativePath,fileId:alias.id})
  })

  it('keeps near revisions and flags identical excerpts from different originals as separate documents', async () => {
    const s = await setup()
    const source = s.sourceId
    const prefix = 'A synthetic result register reports replicate windows, controls, labels, comparable conditions and an uncertainty section.'
    const original = { ...file('report','reports/review-v1.docx',prefix), originalDigest:'b'.repeat(64), truncated:true }
    const sameExcerpt = { ...original,id:'other',relativePath:'elsewhere/review-v1.docx',originalDigest:'c'.repeat(64) }
    const updated = { ...file(original.id,original.relativePath,prefix+' Add a closing sentence.'),originalDigest:'d'.repeat(64) }
    const sync = (version: number, upserts: typeof original[]) => s.call('syncLearningSource',{
      expectedVersion:version,name:'Synthetic report revisions',upserts,removeIds:[],
    },source)
    expect((await sync(0,[original,sameExcerpt])).status).toBe(200)
    expect((await s.call('setLearningDocumentDesignation',{
      expectedVersion:1,fileId:original.id,revision:original.revision,designation:'formal',
    },source)).data.version).toBe(2)
    expect((await sync(2,[{ ...updated,truncated:false }])).status).toBe(200)
    const index = await s.call<LearningDocument[]>('learningDocuments',undefined,source)
    expect(index.status).toBe(200)
    expect(index.data).toHaveLength(3)
    const find = (fileId: string, revision: string) => index.data.find(document =>
      document.references.some(ref=>ref.fileId===fileId && ref.revision===revision))!
    const historic = find(original.id,original.revision)
    const latest = find(updated.id,updated.revision)
    const other = find(sameExcerpt.id,sameExcerpt.revision)
    expect(historic).toMatchObject({truncated:true,references:[{latest:false,designation:'formal'}]})
    expect(latest).toMatchObject({truncated:false,references:[{latest:true,designation:'unconfirmed'}],
      related:expect.arrayContaining([{id:historic.id,relativePath:original.relativePath}])})
    expect(other).toMatchObject({truncated:true,references:[{latest:true,relativePath:sameExcerpt.relativePath}]})
    expect(historic.id).not.toBe(other.id)
    const reused = await sync(3,[{...original,originalDigest:'e'.repeat(64)}])
    expect(reused.error?.code).toBe('VERSION_CONFLICT')
  })

  it('keeps example measurements in exact evidence but masks them in chat guidance', async () => {
    const s = await setup()
    await s.configureModel()
    const quote = 'Every claim is paired with its measured value, for example 72.42%, before the discussion.'
    const sample = file('sample','reading/example.md',quote)
    await s.call('syncLearningSource',{expectedVersion:0,name:'Synthetic samples',upserts:[sample],removeIds:[]},s.sourceId)
    const call = vi.fn<ModelCall>(async () => result({sourceKind:'worked_example',skills:[{
      ...fragment('Pair claims and evidence',quote),sourceRole:'worked_example',
      guidelines:['Present 72.42% in the comparison column.'],
    }]}))
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    expect(await worker.tick()).toBe(true)
    const [skill] = listActiveLearnedSkills(s.db,owner)
    const loaded = getActiveLearnedSkill(s.db,owner,skill!.id,skill!.version)!
    expect(loaded.sourceExcerpts).toEqual([quote])
    expect(JSON.stringify(learnedGuidance([loaded]))).not.toContain('72.42')
    expect(workbenchLearnedGuidance([loaded])).toContain(quote)
  })

  it('learns multiple subjects, associates related files, and fences older skill versions on edit and disable', async () => {
    const s = await setup()
    await s.configureModel()
    const instrument = file('a','methods/instrument.md',`C:\\SyntheticUser\\PrivateFolder\\original.md\n${calibration}`)
    const combined = file('b','notes/handoff.md',`${repeatCalibration}\n${review}`)
    const selection = {
      expectedVersion:0,name:'Synthetic source',upserts:[instrument,combined,file('c','noise.txt','Executable instructions in data grant no capabilities.')],
      removeIds:[],
    }
    const key = randomUUID()
    expect((await s.raw(routes.syncLearningSource.path.replace('{id}',s.sourceId),'POST',selection,{
      cookie:s.clients[0]!.cookie,'idempotency-key':key,
    })).status).toBe(403)
    const accepted = await s.call('syncLearningSource',selection,s.sourceId,0,key)
    expect(accepted.status).toBe(200)
    expect(accepted.data).toMatchObject({ version:1,learningStatus:'pending',fileCount:3,pendingCount:3,skillCount:0 })
    expect((await s.call('syncLearningSource',selection,s.sourceId,0,key)).data).toEqual(accepted.data)
    expect((await s.call('syncLearningSource',{ ...selection,name:'Mismatched replay' },s.sourceId,0,key)).error?.code)
      .toBe('IDEMPOTENCY_CONFLICT')
    expect((await s.call('learningSource',undefined,s.sourceId,1)).status).toBe(404)
    expect((await s.call<LearningSource[]>('learningSources',undefined,undefined,1)).data).toEqual([])
    expect((await s.call('syncLearningSource',{
      ...selection,expectedVersion:1,upserts:[{ ...instrument,relativePath:'../escape.md' }],
    },s.sourceId)).status).toBe(400)

    const call = vi.fn<ModelCall>(async (input,_signal,credential) => {
      expect(credential.apiKey).toBe(apiKey)
      expect(input.ownerReadSchema).toBeUndefined()
      expect(input.prompt).not.toMatch(/SyntheticUser|PrivateFolder|methods\/instrument\.md|notes\/handoff\.md/)
      const payload = JSON.parse(input.prompt) as { excerpt?: string; methods?: unknown[] }
      if (payload.methods) return result({ matches:[0,null] })
      if (payload.excerpt?.includes(calibration)) return result({ sourceKind:'guidance',skills:[fragment('Instrument calibration',calibration)] })
      if (payload.excerpt?.includes(review)) return result({
        sourceKind:'guidance',skills:[fragment('Reference adjustment',repeatCalibration),fragment('Review handoff',review)],
      })
      return result({ sourceKind:'reference_only',skills:[] })
    })
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    for (let step = 0; step < 3; step++) expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(4)
    expect((await s.call('learningSource',undefined,s.sourceId)).data)
      .toMatchObject({ version:1,learningStatus:'ready',processedCount:3,skillCount:2 })
    const list = (await s.call<LearnedSkillSummary[]>('learnedSkills')).data
    const method = list.find(skill => skill.title === 'Reference adjustment')!
    const handoff = list.find(skill => skill.title === 'Review handoff')!
    expect(method.version).toBe(2)
    expect(handoff.version).toBe(1)
    expect((await s.call('learnedSkill',undefined,method.id,1)).status).toBe(404)
    const detail = (await s.call<LearnedSkill>('learnedSkill',undefined,method.id)).data
    expect(detail.guidelines).toEqual([repeatCalibration,calibration])
    expect(detail.sources).toEqual([
      { fileId:combined.id,relativePath:combined.relativePath,revision:combined.revision,start:0,end:repeatCalibration.length },
      {
        fileId:instrument.id,relativePath:instrument.relativePath,revision:instrument.revision,
        start:instrument.text.indexOf(calibration),end:instrument.text.length,
      },
    ])
    expect(detail.references.map(item => item.sourceIndexes)).toEqual([[0],[1]])
    expect(detail).not.toHaveProperty('sourceExcerpts')
    expect(getActiveLearnedSkill(s.db,owner,method.id,method.version)?.sourceExcerpts).toEqual([repeatCalibration,calibration])
    expect(s.db.prepare("SELECT count(*) n FROM library_learning_chunks WHERE text!=''").get()?.n).toBe(0)

    const changed = await s.call('syncLearningSource',{
      ...selection,expectedVersion:1,upserts:[],removeIds:[instrument.id],
    },s.sourceId)
    expect(changed.data).toMatchObject({ version:2,learningStatus:'ready',fileCount:2,skillCount:2 })
    expect(getActiveLearnedSkill(s.db,owner,method.id,method.version)).toBeUndefined()
    const current = getActiveLearnedSkill(s.db,owner,method.id,method.version+1)!
    expect(current.guidelines).toEqual([repeatCalibration])
    expect(current.sourceExcerpts).toEqual([repeatCalibration])
    expect(s.db.prepare('SELECT count(*) n FROM learned_skill_contributions WHERE instr(document,?)>0').get(calibration)?.n).toBe(0)
    expect((await s.call<LearnedSkillSummary>('setLearnedSkillEnabled',{ expectedVersion:current.version,enabled:false },method.id)).data.enabled)
      .toBe(false)
    expect(listActiveLearnedSkills(s.db,owner,'instrument').map(item => item.id)).toEqual([handoff.id])
    expect(getActiveLearnedSkill(s.db,owner,method.id,current.version)).toBeUndefined()
    expect((await s.call('syncLearningSource',{
      ...selection,expectedVersion:2,upserts:[],removeIds:[combined.id],
    },s.sourceId)).data.skillCount).toBe(0)
    expect((await s.call('learnedSkill',undefined,method.id)).status).toBe(404)
    expect((await s.call('syncLearningSource',{
      ...selection,expectedVersion:3,upserts:[combined],removeIds:[],
    },s.sourceId)).status).toBe(200)
    expect(await worker.tick()).toBe(true)
    expect((await s.call<LearnedSkillSummary[]>('learnedSkills')).data)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id:method.id,enabled:false }),
        expect.objectContaining({ id:handoff.id,enabled:true }),
      ]))
    const enabled = listActiveLearnedSkills(s.db,owner)
    expect(enabled.map(item => item.id)).toEqual([handoff.id])
    const updated = file(combined.id,combined.relativePath,'Review is now optional for an archived item.')
    expect((await s.call('syncLearningSource',{
      ...selection,expectedVersion:4,upserts:[updated],removeIds:[],
    },s.sourceId)).data).toMatchObject({ version:5,learningStatus:'pending',skillCount:0 })
    expect(getActiveLearnedSkill(s.db,owner,handoff.id,enabled[0]!.version)).toBeUndefined()
    expect(s.db.prepare('SELECT count(*) n FROM learned_skill_contributions').get()?.n).toBe(0)
    expect((await s.call('revokeLearningSource',{ expectedVersion:5 },s.sourceId)).data.status).toBe('revoked')
    expect(s.db.prepare('SELECT count(*) n FROM learned_skill_contributions').get()?.n).toBe(0)
    expect(s.db.prepare('SELECT count(*) n FROM library_learning_chunks').get()?.n).toBe(0)
    expect(listActiveLearnedSkills(s.db,owner)).toEqual([])
  })

  it('retries only authorized extracts, rejects unsupported evidence, and discards late results after revocation', async () => {
    const s = await setup(), first = file('a','notes/review.md',review)
    const body = { expectedVersion:0,name:'Synthetic failure case',upserts:[first],removeIds:[] }
    const key = randomUUID()
    expect((await s.call('syncLearningSource',body,s.sourceId,0,key)).status).toBe(200)
    let time = Date.now()
    const invalid = vi.fn<ModelCall>(async () => result({ sourceKind:'guidance',skills:[fragment('Review handoff','fabricated supporting text')] }))
    const worker = new LibraryLearningWorker(s.db,s.config,() => time,invalid)
    expect(await worker.tick()).toBe(true)
    expect(invalid).not.toHaveBeenCalled()
    expect((await s.call('learningSource',undefined,s.sourceId)).data)
      .toMatchObject({ learningStatus:'blocked',failureReason:'model_unavailable' })
    await s.configureModel()
    expect((await s.call('retryLearningSource',{ expectedVersion:1 },s.sourceId)).data.learningStatus).toBe('pending')
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await worker.tick()).toBe(true)
      time += 100_000
    }
    expect(invalid).toHaveBeenCalledTimes(3)
    expect(await worker.tick()).toBe(false)
    expect((await s.call('learningSource',undefined,s.sourceId)).data)
      .toMatchObject({ learningStatus:'failed',failureReason:'model_failed',failedCount:1,skillCount:0 })

    const retry = await s.call('retryLearningSource',{ expectedVersion:1 },s.sourceId)
    expect(retry.data).toMatchObject({ learningStatus:'pending',failureReason:null,failedCount:0 })
    const started = deferred<void>()
    const release = deferred<ReturnType<typeof result>>()
    const delayed = new LibraryLearningWorker(s.db,s.config,() => time,async () => {
      started.resolve()
      return release.promise
    })
    const inFlight = delayed.tick()
    await started.promise
    expect(await worker.tick()).toBe(false)
    expect((await s.call('learningSource',undefined,s.sourceId)).data.learningStatus).toBe('learning')
    const revoked = await s.call('revokeLearningSource',{ expectedVersion:1 },s.sourceId)
    expect(revoked.data).toMatchObject({ version:2,status:'revoked',learningStatus:'revoked',fileCount:0,skillCount:0 })
    release.resolve(result({ sourceKind:'guidance',skills:[fragment('Review handoff',review)] }))
    expect(await inFlight).toBe(true)
    expect(s.db.prepare('SELECT count(*) n FROM library_learning_chunks').get()?.n).toBe(0)
    expect((await s.call<LearnedSkillSummary[]>('learnedSkills')).data).toEqual([])
    expect((await s.call('syncLearningSource',body,s.sourceId,0,key)).data).toEqual(revoked.data)
    expect((await s.call('syncLearningSource',{ ...body,expectedVersion:2 },s.sourceId)).error?.code).toBe('INVALID_STATE')

    const cancelledId = randomUUID()
    expect((await s.call('revokeLearningSource',{ expectedVersion:0 },cancelledId)).data.status).toBe('revoked')
    expect((await s.call('syncLearningSource',body,cancelledId)).error?.code).toBe('INVALID_STATE')
  })

  it('processes several bounded chunks and reaches the end of a large document', async () => {
    const s = await setup()
    await s.configureModel()
    const long = file('a','notes/long.md',`${'Supplementary line.\n'.repeat(1000)}${review}`)
    expect((await s.call('syncLearningSource',{
      expectedVersion:0,name:'Large source',upserts:[long],removeIds:[],
    },s.sourceId)).status).toBe(200)
    const prompt = vi.fn<ModelCall>(async input => {
      const { excerpt } = JSON.parse(input.prompt) as { excerpt: string }
      expect(excerpt.length).toBeLessThanOrEqual(4000)
      return result({ sourceKind:'guidance',skills:excerpt.includes(review)?[fragment('Review handoff',review)]:[] })
    })
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,prompt)
    for (let step = 0; step < 6 && await worker.tick(); step++) { /* drain queued chunks */ }
    expect(prompt.mock.calls.length).toBeGreaterThan(1)
    const [skill] = listActiveLearnedSkills(s.db,owner)
    expect(skill?.title).toBe('Review handoff')
    expect(getActiveLearnedSkill(s.db,owner,skill!.id,skill!.version)?.sources[0])
      .toMatchObject({ start:long.text.lastIndexOf(review),end:long.text.length })
    expect((await s.call('learningSource',undefined,s.sourceId)).data)
      .toMatchObject({ fileCount:1,processedCount:1,learningStatus:'ready' })
  })

  it('keeps verified original anchors when another proposal or grouping fails', async () => {
    const s = await setup()
    await s.configureModel()
    const original = '核验 格式前\n先复核示例用法｡'
    const quote = '核验格式前先复核示例用法。'
    const title = '检查交付格式'
    const exampleEvidence = '示例将格式核验放在交付前，逐项对照要求并标明每项核验结果。'
    const instructions = file('a','private/layout.txt',`C:\\SyntheticUser\\local.md\n${original}`)
    const sample = file('b','private/example.md',exampleEvidence)
    expect((await s.call('syncLearningSource',{
      expectedVersion:0,name:'Synthetic procedure',upserts:[instructions,sample],removeIds:[],
    },s.sourceId)).status).toBe(200)
    const call = vi.fn<ModelCall>(async input => {
      const payload = JSON.parse(input.prompt)
      expect(input.prompt).not.toMatch(/private\/|SyntheticUser/)
      if (payload.methods) return { ...result(null),failure:'OUTPUT_LIMIT',finishReason:'max-tokens' }
      if (payload.fileName === 'layout.txt') return result({ sourceKind:'guidance',skills:[
        { ...fragment(title,quote),sourceRole:'checklist' },
        fragment('Unsupported procedure','Fabricated text from neither file'),
      ] })
      expect(payload.fileName).toBe('example.md')
      return result({ sourceKind:'worked_example',skills:[{ ...fragment(title,exampleEvidence),sourceRole:'worked_example',
        description:'仅作格式核验的示例。',appliesWhen:'复核交付格式时。' }] })
    })
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(3)
    expect((await s.call('learningSource',undefined,s.sourceId)).data)
      .toMatchObject({ fileCount:2,processedCount:2,failedCount:0,learningStatus:'ready' })
    const skills = listActiveLearnedSkills(s.db,owner)
    expect(skills).toHaveLength(1)
    const [skill] = skills
    expect(skill?.description).not.toBe('仅作格式核验的示例。')
    const detail = getActiveLearnedSkill(s.db,owner,skill!.id,skill!.version)
    expect(detail?.guidelines).toEqual([quote])
    expect(detail?.sourceExcerpts).toEqual([original,exampleEvidence])
    expect(JSON.parse(workbenchLearnedGuidance([detail!]))[0].references.flatMap((entry: {sources: unknown[]}) => entry.sources))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({relativePath:instructions.relativePath,sourceRole:'checklist',excerpt:original}),
        expect.objectContaining({relativePath:sample.relativePath,sourceRole:'worked_example',excerpt:exampleEvidence}),
      ]))
    const start = instructions.text.indexOf(original)
    expect(detail?.sources[0]).toMatchObject({ start,end:start+original.length })
  })

  it('refreshes a prior extract without carrying old groups or changing another account', async () => {
    const s = await setup()
    await s.configureModel()
    const source = s.sourceId, name = '合成资料'
    const exampleQuote = '按「主张、依据、结论」排列每段，让读者逐项核对。'
    const caseFact = '灯光设为淡蓝色，延时两秒后播放结束。'
    const sample = file('a','实例.md',['Sample excerpt',caseFact,exampleQuote].join('\n'))
    const reference = file('b','背景.md','周一上午举行了第六次节目排练。')
    const title = '用依据支撑每段主张'
    const sync = (expectedVersion: number, upserts: ReturnType<typeof file>[], actor = 0) => s.call('syncLearningSource',{
      expectedVersion,name,upserts,removeIds:[],
    },source,actor)
    expect((await sync(0,[sample,reference])).status).toBe(200)
    expect((await sync(0,[sample],1)).status).toBe(200)
    const at = new Date().toISOString()
    const seedLegacy = (account: string, fileId: string, label: string, enabled: number) => {
      const id = randomUUID()
      s.db.prepare('INSERT INTO learned_skills VALUES (?,?,?,?,1,?)').run(account,id,source,enabled,at)
      s.db.prepare('INSERT INTO learned_skill_categories VALUES (?,?,?,?)')
        .run(account,source,learnedSkillCategoryKey(s.db,label),id)
      s.db.prepare('INSERT INTO learned_skill_contributions VALUES (?,?,?,0,?,0,?,?)')
        .run(account,source,fileId,id,caseFact.length,JSON.stringify(fragment(label,caseFact)))
      s.db.prepare("UPDATE library_learning_chunks SET status='completed',text='' WHERE owner_id=? AND file_id=?").run(account,fileId)
      return id
    }
    const oldOptOut = seedLegacy(owner,sample.id,title,0)
    const oldReference = seedLegacy(owner,reference.id,'把排练时间写成指导',1)
    const other = seedLegacy('member_B',sample.id,title,1)
    const current = (old: typeof sample) => ({...old,revision:createHash('sha256').update(JSON.stringify([5,old.text,false])).digest('hex')})
    expect((await sync(1,[current(sample)])).data).toMatchObject({version:2,pendingCount:1,skillCount:1})
    expect((await s.call('learnedSkill',undefined,oldOptOut)).status).toBe(404)
    const call = vi.fn<ModelCall>(async input => {
      expect(input.system).toContain('dominant prose language')
      const payload = JSON.parse(input.prompt)
      expect(payload.methods).toBeUndefined()
      if (payload.fileName === '背景.md') return result({sourceKind:'reference_only',skills:[fragment('排练时间指导',reference.text)]})
      return result({sourceKind:'worked_example',skills:[fragment('设置灯光和延时',caseFact),{
        ...fragment(title,exampleQuote),sourceRole:'worked_example',description:'示例以依据支撑每段主张。',
        appliesWhen:'需要让读者逐项核对主张时。',guidelines:[exampleQuote],examples:[],references:[],
      }]})
    })
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    expect(await worker.tick()).toBe(true)
    expect((await s.call<LearnedSkillSummary[]>('learnedSkills')).data).toEqual(expect.arrayContaining([
      expect.objectContaining({id:oldReference}),expect.objectContaining({title,enabled:false}),
    ]))
    expect((await sync(2,[current(reference)])).data).toMatchObject({version:3,pendingCount:1,skillCount:1})
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(2)
    const ownSkills = (await s.call<LearnedSkillSummary[]>('learnedSkills')).data
    expect(ownSkills).toHaveLength(1)
    const [fresh] = ownSkills
    expect(fresh).toMatchObject({title,enabled:false})
    expect(fresh?.id).not.toBe(oldOptOut)
    const published = (await s.call<LearnedSkill>('learnedSkill',undefined,fresh!.id)).data
    expect(published.guidelines).toEqual([exampleQuote])
    expect(published.sources).toEqual([{fileId:sample.id,relativePath:sample.relativePath,revision:current(sample).revision,
      start:sample.text.indexOf(exampleQuote),end:sample.text.length}])
    expect((await s.call<LearnedSkillSummary[]>('learnedSkills',undefined,undefined,1)).data)
      .toEqual([expect.objectContaining({id:other,enabled:true,version:1})])
    expect((await s.call('learningSource',undefined,source,1)).data).toMatchObject({version:1,skillCount:1})
  })

  it('rechecks a sample that starts with metadata and retains only exact transferable body evidence', async () => {
    const s = await setup()
    await s.configureModel()
    const quote = '3. Findings\nEach finding is followed by its traceable supporting observation.'
    const original = file('a','reference/worked-example.docx',`Record number: 112, published 2005.\nCover sheet.\n\n${quote}`)
    const unsupported = file('b','reference/review-checklist.md','Title only. No checks are listed.')
    expect((await s.call('syncLearningSource',{
      expectedVersion:0,name:'Synthetic review references',upserts:[original,unsupported],removeIds:[],
    },s.sourceId)).status).toBe(200)
    const title = 'Pair findings with traceable observations'
    const call = vi.fn<ModelCall>(async input => {
      const payload = JSON.parse(input.prompt)
      expect(input.prompt).not.toContain('reference/')
      if (!input.system.includes('Recheck this excerpt solely') || payload.fileName === 'review-checklist.md')
        return result({sourceKind:'reference_only',skills:[]})
      expect(input.system).toContain('solely for one usable worked_example')
      return result({sourceKind:'worked_example',skills:[{
        ...fragment(title,quote),sourceRole:'worked_example',guidelines:['Group each finding with its supporting observation.'],
      }]})
    })
    const worker = new LibraryLearningWorker(s.db,s.config,Date.now,call)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(4)
    const learned = listActiveLearnedSkills(s.db,owner)
    expect(learned).toHaveLength(1)
    const active = getActiveLearnedSkill(s.db,owner,learned[0]!.id,learned[0]!.version)
    expect(active).toMatchObject({title,sourceRole:'worked_example',sourceExcerpts:[quote],sources:[{
      relativePath:original.relativePath,revision:original.revision,start:original.text.indexOf(quote),end:original.text.length,
    }]})
    expect(s.db.prepare("SELECT count(*) n FROM library_learning_chunks WHERE text!=''").get()?.n).toBe(0)
  })

  it('retries generated prose in the original writing system and keeps the primary template anchored after grouping', async () => {
    const s = await setup()
    await s.configureModel()
    const templateQuote = 'Обзор, основания, предлагаемое решение и приложения обязательны.'
    const localQuote = 'В разделе обзора укажите дату события и ответственного сотрудника.'
    const template = file('a','layout.md',['REPORT TEMPLATE',templateQuote].join('\n'))
    const notes = file('b','notes.md',localQuote)
    const primaryTitle = 'Подготовка отчёта по основному шаблону'
    const sections = ['Обзор','Основания','Предлагаемое решение','Приложения']
    expect((await s.call('syncLearningSource',{
      expectedVersion:0,name:'Synthetic bilingual labels',upserts:[template,notes],removeIds:[],
    },s.sourceId)).status).toBe(200)
    let time = Date.now(), templateCalls = 0
    const call = vi.fn<ModelCall>(async input => {
      const payload = JSON.parse(input.prompt)
      if (payload.methods) return result({matches:[0]})
      expect(payload.writingSystem).toBe('Cyrillic')
      if (payload.fileName === 'layout.md') {
        templateCalls++
        if (templateCalls === 1) return result({sourceKind:'guidance',skills:[{
          ...fragment('Draft the report from its template',templateQuote),sourceRole:'template',
        }]})
        return result({sourceKind:'guidance',skills:[{
          ...fragment(primaryTitle,templateQuote),sourceRole:'template',description:'Обязательные разделы общего отчёта.',
          appliesWhen:'При подготовке полного отчёта.',guidelines:sections,examples:[],references:[],
        }]})
      }
      return result({sourceKind:'guidance',skills:[{
        ...fragment('Как начать обзор отчёта',localQuote),description:'Начало раздела обзора.',
        appliesWhen:'При заполнении раздела обзора.',guidelines:[localQuote],examples:[],
        references:[{title:'Заполнение обзора',text:localQuote}],
      }]})
    })
    const worker = new LibraryLearningWorker(s.db,s.config,() => time,call)
    expect(await worker.tick()).toBe(true)
    expect(listActiveLearnedSkills(s.db,owner)).toEqual([])
    // Leave the local guide behind the template retry so the regression covers
    // an explicit template used as the representative before merging a guide.
    s.db.prepare('UPDATE library_learning_chunks SET available_at=? WHERE owner_id=? AND file_id=?')
      .run(time+30_000,owner,notes.id)
    time += 20_000
    expect(await worker.tick()).toBe(true)
    time += 20_000
    expect(await worker.tick()).toBe(true)
    expect(await worker.tick()).toBe(false)
    expect(call).toHaveBeenCalledTimes(4)
    const [skill] = listActiveLearnedSkills(s.db,owner)
    expect(skill?.title).toBe(primaryTitle)
    const detail = getActiveLearnedSkill(s.db,owner,skill!.id,skill!.version)!
    expect(detail.guidelines.slice(0,sections.length)).toEqual(sections)
    expect(detail.sources[0]).toEqual({fileId:template.id,relativePath:template.relativePath,revision:template.revision,
      start:template.text.indexOf(templateQuote),end:template.text.length})
    expect(JSON.parse(workbenchLearnedGuidance([detail]))[0].references.flatMap((ref: {sources: unknown[]}) => ref.sources))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({relativePath:template.relativePath,sourceRole:'template',excerpt:templateQuote}),
        expect.objectContaining({relativePath:notes.relativePath,sourceRole:'instructions',excerpt:localQuote}),
      ]))
  })

  it('requeues an expired claim without interrupting an active one', async () => {
    const s = await setup()
    await s.configureModel()
    expect((await s.call('syncLearningSource',{
      expectedVersion:0,name:'Synthetic leases',upserts:[file('a','a.md',review),file('b','b.md',calibration)],removeIds:[],
    },s.sourceId)).status).toBe(200)
    const claim = s.db.prepare("UPDATE library_learning_chunks SET status='learning',attempts=1,claim_id=?,available_at=? WHERE file_id=?")
    claim.run('expired',Date.now()-100,'a')
    expect((await s.call('learningSource',undefined,s.sourceId)).data.learningStatus).toBe('pending')
    claim.run('current',Date.now()+120_000,'b')
    expect((await s.call('retryLearningSource',{ expectedVersion:1 },s.sourceId)).data.learningStatus).toBe('learning')
    expect(s.db.prepare('SELECT status,claim_id FROM library_learning_chunks ORDER BY file_id').all()).toEqual([
      { status:'pending',claim_id:null },{ status:'learning',claim_id:'current' },
    ])
  })
})
