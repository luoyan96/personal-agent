import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { routes, type RouteName } from '@research-agent-platform/contracts'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase } from '../src/database.js'
import { createServer } from '../src/server.js'
import { ChatWorker } from '../src/chat-worker.js'
import type { ModelResult } from '../src/execution-worker.js'

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

const hidden = 'WITHDRAWN_TOPIC_ENTRY_CANARY', visible = 'READABLE_TOPIC_ENTRY_CANARY'
const answer = `这次参考的实验记录为 ${hidden}`
const request = '把上面的内容整理成一份 TeX 文件发我。'
const modelResult = (text: string): ModelResult => ({ text, failure: null, inputTokens: 100, outputTokens: 100, elapsedMs: 20 })

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-workbench-continuity-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const key = join(dir, 'synthetic.key')
  writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', APP_ORIGIN: 'http://127.0.0.1:4423', DATABASE_PATH: join(dir, 'platform.sqlite'),
    BLOB_ROOT: join(dir, 'blobs'), B3_AI_ENABLED: '1', LAB_CREDENTIAL_KEY_FILE: key, CONSTITUTION_RULES: '1' })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db)
  const app = createServer(config), url = await app.listen({ host: '127.0.0.1', port: 0 })
  cleanup.push(() => app.close())
  let cookie = '', csrf = ''
  const call = async (name: RouteName, body: unknown = null, params: Record<string, string> = {}, query = '') => {
    const route = routes[name], response = await fetch(url + route.path.replace(/\{(\w+)\}/g, (_, key: string) => params[key]!) + query, {
      method: route.method,
      headers: { origin: config.origin, 'content-type': 'application/json', 'idempotency-key': randomUUID(), cookie,
        'x-csrf-token': csrf, 'x-acceptcat-file-delegation': 'files-v1', 'x-acceptcat-workbench-edit': 'html-v1',
        'x-acceptcat-task-files': 'files-v1', 'x-acceptcat-workbench-jobs': 'jobs-v1' },
      ...(route.method === 'GET' ? {} : { body: JSON.stringify(body) }),
    })
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return { status: response.status, value: await response.json() as any }
  }
  const ok = async (name: RouteName, body: unknown = null, params: Record<string, string> = {}, status = 200, query = '') => {
    const response = await call(name, body, params, query)
    expect(response.status, JSON.stringify(response.value)).toBe(status)
    return response.value.data
  }
  const account = { username: `workbench_${randomUUID().slice(0, 8)}`, password: '12345678' }
  await ok('register', { ...account, displayName: '合成科研人员' }, {}, 201)
  await ok('login', account)
  csrf = (await ok('session')).csrfToken
  await ok('createPersonalModel', { name: '合成模型', provider: 'deepseek', model: 'deepseek-flash', apiKey: 'synthetic-no-live-key', enabled: true }, {}, 201)
  const own = await ok('personalConversation', {})
  const specialist = await ok('createPersonalAgent', { displayName: '合成研究助手', introduction: '核对提供的文字', capabilityDescription: '给出文字分析', personality: '简洁' }, {}, 201)
  const direct = await ok('createDirectConversation', { contactId: specialist.id })
  const source = (await ok('sendChatMessage', { text: '合成的独立来源' }, { id: direct.id }, 201)).message
  const topic = await ok('createAssistantTopic', { assistantId: own.agent.id, title: '核对合成结论', summary: '验证逐条权限',
    add: [{ section: 'decision', text: hidden, sourceMessageId: source.id }, { section: 'decision', text: visible }] }, {}, 201, '?view=entries')
  const chat = (text: string, replyToMessageId?: string) => ok('agentChatMessage', { text, ...(replyToMessageId ? { replyToMessageId } : {}) }, { id: own.conversation.id }, 201)
  const prior = await chat('对照实验的样本如何编号？')
  const worker = new ChatWorker(db, config, async input => {
    expect(JSON.parse(input.prompt).currentTopic.decisions).toEqual([hidden, visible])
    return modelResult(answer)
  }, undefined, () => Date.now() + 10000)
  expect(await worker.tick()).toBe(true)
  const oldReply = await ok('chatTurn', null, { id: prior.turn.id })
  expect(oldReply.status).toBe('succeeded')
  const saved = JSON.parse(String(db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(prior.turn.id)!.request_json))
  expect(saved.topicReplyEntryIds).toHaveLength(2)

  const withdraw = async () => {
    await ok('withdrawChatMessage', { expectedVersion: 1 }, { id: direct.id, messageId: source.id })
    const current = await ok('assistantTopic', null, { id: topic.id }, 200, '?view=entries')
    expect(JSON.stringify(current)).not.toContain(hidden)
    expect(JSON.stringify(current)).toContain(visible)
  }
  const delegate = async (explicit = true) => chat(request, explicit ? oldReply.outputMessageId : undefined)
  const task = (id: string) => ok('personalWorkTask', null, { id })
  const jobs = () => ok('assistantWorkbenchJobs', null, {}, 200, '?edit=files-v1')
  const setupQuery = '?originals=chat-v2&edit=files-v1'
  const claim = (id: string, requestId: string, deviceId: string) => call('updateAssistantWorkbenchSetup', { action: 'claim', requestId, deviceId }, { id }, setupQuery)
  const prepareDelivery = async (id: string, work: any) => {
    const collection = await ok('createResearchCollection', { name: '合成交付版本', scope: 'task_scoped', taskIds: [id] }, {}, 201)
    const file = await ok('importResearchFile', { filename: 'report.tex', mediaType: 'text/plain', expectedCollectionVersion: collection.version,
      contentBase64: Buffer.from('\\documentclass{article}\n\\begin{document}\nSynthetic record '+ id +'.\n\\end{document}').toString('base64') }, { id: collection.id }, 201)
    return (managed = true) => call('submitPersonalWorkResult', { expectedVersion: work.version, text: '合成工作台交付。',
      ...(managed ? { workbenchRequestId: work.workbenchJob.requestId } : {}),
      sources: [{ kind: 'note', locator: `research-library:${file.id}:v1:${file.sha256}`, label: file.filename }] }, { id })
  }
  const submitFile = async (id: string, work: any) => (await prepareDelivery(id, work))()
  const execute = async (id: string, work: any) => {
    const deviceId = randomUUID(), requestId = work.workbenchJob.requestId
    const grant = await claim(id, requestId, deviceId)
    expect(grant.status, JSON.stringify(grant.value)).toBe(200)
    const selected = grant.value.data.source ?? grant.value.data.chatSource
    await ok('updateAssistantWorkbenchSetup', { action: 'ready', requestId, deviceId, claimToken: grant.value.data.claimToken,
      ...(selected ? { sourceSha256: selected.sha256 } : {}) }, { id }, 200, setupQuery)
    const beforeClaim = Date.now()
    const execution = await ok('claimWorkExecution', { requestId, deviceId }, { kind: 'personal', id })
    const issuedAt = Date.parse(execution.deadlineAt) - (work.workbenchJob.format === 'docx' ? 12 : 3) * 60_000
    expect(issuedAt).toBeGreaterThanOrEqual(beforeClaim)
    expect(issuedAt).toBeLessThanOrEqual(Date.now())
    return { deviceId, requestId, executionId: execution.id }
  }
  return { db, ok, call, own, oldReply, topic, chat, withdraw, delegate, task, jobs, claim, execute, prepareDelivery, submitFile }
}

it.each([true, false])('refuses a withdrawn topic source in an explicit/recent reply (explicit=%s)', async explicit => {
  const s = await fixture()
  await s.withdraw()
  const sent = await s.delegate(explicit)
  expect(sent.turn).not.toHaveProperty('assistantReceipt')
  expect(Number(s.db.prepare('SELECT count(*) n FROM personal_work_tasks').get()!.n)).toBe(0)
  const reply = await s.ok('chatMessageDetails', null, { id: s.own.conversation.id, messageId: sent.turn.outputMessageId })
  expect(reply.message.text).toContain('来源已不可用')
  expect(JSON.stringify(reply)).not.toContain(hidden)
  const fresh = await s.chat('帮我写一份新的 TeX 文件，正文使用本次提供的合成新资料。')
  expect((await s.task(fresh.turn.assistantReceipt.taskId)).workbenchJob.instructions).toContain('合成新资料')
})

it.each([true, false])('preserves readable historical reply text for delegation (explicit=%s)', async explicit => {
  const s = await fixture()
  // Editing an unrelated topic field does not revoke the source of a reply.
  await s.ok('updateAssistantTopic', { expectedVersion: s.topic.version, summary: '新的合成摘要' }, { id: s.topic.id })
  const sent = await s.delegate(explicit)
  const task = await s.task(sent.turn.assistantReceipt.taskId)
  expect(task.workbenchJob.instructions).toContain(answer)
  expect(task.workbenchJob.status).toBe('pending_device')
})

it('stops pending device execution after the source of a selected reply is withdrawn', async () => {
  const s = await fixture(), sent = await s.delegate()
  const id = sent.turn.assistantReceipt.taskId, work = await s.task(id), requestId = work.workbenchJob.requestId, deviceId = randomUUID()
  expect(work.workbenchJob.instructions).toContain(answer)
  await s.withdraw()
  const blocked = await s.task(id)
  expect(blocked.workbenchJob).toMatchObject({ status: 'blocked', failure: 'authority_changed' })
  expect(blocked.workbenchJob.instructions).not.toContain(hidden)
  expect(await s.jobs()).not.toContainEqual({ taskId: id, requestId })
  expect((await s.claim(id, requestId, deviceId)).status).toBe(403)
  expect((await s.call('claimWorkExecution', { requestId, deviceId }, { kind: 'personal', id })).status).toBe(403)
  expect(blocked.result).toBeNull()
})

it('gives an authorized Word delegation twelve minutes and keeps heartbeat, device and source checks', async () => {
  const s = await fixture()
  const sent = await s.chat('把上面的内容整理成一份 Word 文件发我。',s.oldReply.outputMessageId)
  const id = sent.turn.assistantReceipt.taskId, work = await s.task(id), target = { kind: 'personal', id }
  expect(work.workbenchJob.format).toBe('docx')
  const receipt = await s.execute(id,work)
  const claim = {deviceId:receipt.deviceId,requestId:receipt.requestId}
  const original = await s.ok('claimWorkExecution',claim,target)
  expect(original.id).toBe(receipt.executionId)
  expect((await s.call('claimWorkExecution',{...claim,deviceId:randomUUID()},target)).status).toBe(403)
  const running = {...receipt,phase:'running'}
  expect((await s.ok('reportWorkExecution',running,target)).deadlineAt).toBe(original.deadlineAt)
  s.db.prepare("UPDATE work_executions SET document=json_set(document,'$.heartbeatAt',?) WHERE id=?")
    .run(new Date(Date.now()-31_000).toISOString(),receipt.executionId)
  expect((await s.ok('workExecution',null,target)).execution).toMatchObject({phase:'uncertain',deadlineAt:original.deadlineAt})
  expect((await s.ok('reportWorkExecution',running,target)).deadlineAt).toBe(original.deadlineAt)
  await s.withdraw()
  expect((await s.call('reportWorkExecution',running,target)).status).toBe(403)
  expect((await s.ok('reportWorkExecution',{...receipt,phase:'stopped'},target)).phase).toBe('stopped')
})

it.each(['running', 'finished'] as const)('rejects a late delivery after withdrawal of the selected reply source (previous phase=%s)', async phase => {
  const s = await fixture(), sent = await s.delegate()
  const id = sent.turn.assistantReceipt.taskId, work = await s.task(id), execution = await s.execute(id, work)
  const target = { kind: 'personal', id }, submit = await s.prepareDelivery(id, work)
  const report = (status: string) => s.call('reportWorkExecution', { ...execution, phase: status }, target)
  expect((await report(phase)).status).toBe(200)
  await s.withdraw()
  const storedExecution = () => s.db.prepare('SELECT document FROM work_executions WHERE id=?').get(execution.executionId)
  const before = storedExecution()
  expect((await report('running')).status).toBe(403)
  // An existing terminal receipt can be replayed. A running device whose
  // sources were withdrawn can only acknowledge stopping, not report success.
  expect((await report('finished')).status).toBe(phase === 'finished' ? 200 : 403)
  expect(storedExecution()).toEqual(before)
  expect((await submit()).status).toBe(403)
  expect((await submit(false)).status).toBe(403)
  if (phase === 'running') expect((await report('stopped')).value.data.phase).toBe('stopped')
  expect((await s.task(id)).result).toBeNull()
  expect(s.db.prepare("SELECT 1 FROM idempotency_results WHERE command='submitPersonalWorkResult' AND resource_id=?").get(id)).toBeUndefined()
})

it('accepts a valid delivery and exact-version revision, then blocks new reuse after source withdrawal', async () => {
  const s = await fixture(), sent = await s.delegate()
  const id = sent.turn.assistantReceipt.taskId, work = await s.task(id), execution = await s.execute(id, work)
  await s.ok('reportWorkExecution', { ...execution, phase: 'finished' }, { kind: 'personal', id })
  const submitted = await s.submitFile(id, work)
  expect(submitted.status, JSON.stringify(submitted.value)).toBe(200)
  const deliveryId = submitted.value.data.result.messageId
  const next = await s.chat('就按上一版来，再补一句“确认时间”。', deliveryId)
  const revision = await s.task(next.turn.assistantReceipt.taskId)
  expect(revision.workbenchJob.sourceFiles).toHaveLength(1)
  const secondExecution = await s.execute(revision.id, revision)
  await s.ok('reportWorkExecution', { ...secondExecution, phase: 'finished' }, { kind: 'personal', id: revision.id })
  const secondDelivery = await s.submitFile(revision.id, revision)
  expect(secondDelivery.status, JSON.stringify(secondDelivery.value)).toBe(200)
  const secondDeliveryId = secondDelivery.value.data.result.messageId
  const again = await s.chat('就按上一版来，再补一句“确认地点”。', secondDeliveryId)
  const third = await s.task(again.turn.assistantReceipt.taskId)
  expect(third.workbenchJob.sourceFiles).toHaveLength(1)
  await s.withdraw()
  expect((await s.task(revision.id)).workbenchJob).toMatchObject({ status: 'blocked', failure: 'authority_changed' })
  expect((await s.task(third.id)).workbenchJob).toMatchObject({ status: 'blocked', failure: 'authority_changed' })
  const retry = await s.chat('把这份成果再整理成一份 TeX 文件。', secondDeliveryId)
  expect(retry.turn).not.toHaveProperty('assistantReceipt')
  // Historical receipts remain queryable as history.
  expect((await s.task(id)).result.messageId).toBe(deliveryId)
})
