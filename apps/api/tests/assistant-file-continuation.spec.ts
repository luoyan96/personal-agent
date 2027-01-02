import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { provisionTestAccounts } from '../src/auth.js'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import { createServer } from '../src/server.js'
import { assistantWorkbenchImpact } from '../src/assistant-workbench-authority.js'

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

const markup = (color: string, content: string) => `<!doctype html><style>h1 {color:${color}}</style><h1>青桐样张</h1><p>${content}</p>`
const taskHeaders = { 'x-acceptcat-task-files': 'files-v1', 'x-acceptcat-workbench-jobs': 'jobs-v1',
  'x-acceptcat-workbench-edit': 'html-v1', 'x-acceptcat-file-delegation': 'files-v1' }

async function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'assistant-file-continuation-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const keyFile = path.join(dir, 'synthetic-master.key')
  writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: path.join(dir, 'db.sqlite'), BLOB_ROOT: path.join(dir, 'blobs'),
    APP_ORIGIN: 'http://127.0.0.1:4499', LAB_CREDENTIAL_KEY_FILE: keyFile })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db)
  seed(db, 'test')
  const password = randomBytes(16).toString('hex')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(letter => ({ memberId: `member_${letter}`, username: `revision_${letter}`, password })))
  const app = createServer(config)
  cleanup.push(() => app.close())
  const accounts: Array<{ cookie: string; 'x-csrf-token': string }> = []
  for (const letter of ['A', 'B']) {
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: config.origin },
      payload: { username: `revision_${letter}`, password } })
    expect(login.statusCode, login.body).toBe(200)
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    const session = (await app.inject({ url: '/api/v1/auth/session', headers: { cookie } })).json().data
    accounts.push({ cookie, 'x-csrf-token': session.csrfToken })
  }
  const send = (route: string, payload?: Record<string, unknown>, actor = 0, key: string = randomUUID(), headers?: Record<string, string>) => app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1/' + route, ...(payload ? { payload } : {}),
    headers: { origin: config.origin, 'idempotency-key': key, ...accounts[actor], ...taskHeaders, ...headers },
  })
  const ok = async (route: string, payload?: Record<string, unknown>, status = 200, actor = 0, key?: string, headers?: Record<string, string>) => {
    const result = await send(route, payload, actor, key, headers)
    expect(result.statusCode, result.body).toBe(status)
    return result.json().data
  }
  const conversations = await Promise.all([0, 1].map(async actor => (await ok('chat/personal-conversation', {}, 200, actor)).conversation.id as string))
  const chat = (text: string, replyToMessageId?: string, actor = 0, key?: string, headers?: Record<string, string>) => ok(`chat/conversations/${conversations[actor]}/agent-messages`,
    { text, ...(replyToMessageId ? { replyToMessageId } : {}) }, 201, actor, key, headers)
  const task = (id: string) => ok('work/tasks/' + id)
  const taskCount = () => Number(db.prepare('SELECT count(*) count FROM personal_work_tasks').get()!.count)
  const first = async (text = '把这份网页的标题改成紫色，发回修订稿。') => {
    const { turn, message } = await ok(`chat/conversations/${conversations[0]}/agent-files`, {
      filename: '青桐样张.html', mediaType: 'text/html', contentBase64: Buffer.from(markup('black', '原始样张')).toString('base64'),
      text,
    }, 201)
    return { id: turn.assistantReceipt.taskId as string, messageId: message.id as string, replyId: turn.outputMessageId as string }
  }
  const claim = async (id: string) => {
    const current = await task(id), deviceId = randomUUID(), requestId = current.workbenchJob.requestId
    const url = `work/tasks/${id}/workbench-setup?originals=chat-v2&edit=files-v1`
    const setup = await ok(url, { action: 'claim', deviceId, requestId })
    const selected = setup.chatSource ?? setup.source
    await ok(url, { action: 'ready', deviceId, requestId, claimToken: setup.claimToken, ...(selected ? { sourceSha256: selected.sha256 } : {}) })
    const execution = await ok(`work-execution/personal/${id}/claim`, { deviceId, requestId })
    return { deviceId, requestId, executionId: execution.id }
  }
  const finish = async (id: string, native: Awaited<ReturnType<typeof claim>>, filename: string, content: string) => {
    await ok(`work-execution/personal/${id}/report`, { ...native, phase: 'finished' })
    const collection = await ok('research-library/collections', { name: '合成交付', scope: 'task_scoped', taskIds: [id] }, 201)
    const file = await ok(`research-library/collections/${collection.id}/files`, { filename, mediaType: 'text/html',
      expectedCollectionVersion: collection.version, contentBase64: Buffer.from(content).toString('base64') }, 201)
    const locator = `research-library:${file.id}:v${file.version}:${file.sha256}`
    const current = await task(id)
    const submitted = await ok(`work/tasks/${id}/result`, { expectedVersion: current.version, text: '合成执行已经保存文件。',
      workbenchRequestId: native.requestId, sources: [{ kind: 'note', locator, label: filename }] })
    return { file, receiptId: submitted.result.messageId as string, locator }
  }
  function yesterday(id: string, messages: string[]) {
    const timestamp = new Date(Date.now() - 86_400_000).toISOString()
    for (const message of messages) db.prepare("UPDATE chat_messages SET document=json_set(document,'$.createdAt',?) WHERE id=?").run(timestamp, message)
    db.prepare('UPDATE personal_work_tasks SET created_at=?,updated_at=? WHERE id=?').run(timestamp, timestamp, id)
  }
  return { db, send, ok, chat, task, taskCount, first, claim, finish, yesterday, conversations }
}

it.each([
  ['帮我把上传文件里的术语替换成中文，另存一份发给我。', false, false],
  ['把投稿要求整理为 Word，摘要要覆盖三项要求。', false, false],
  ['把标题改成“覆盖原稿”，不要覆盖原件，也不要转发给任何人。', false, false],
  ['修订文档，做好后发课题组群。', false, true],
  ['另存副本并发给我们的导师。', false, true],
  ['改好后直接覆盖原文件。', true, false],
  ['制作新的私人副本，再发给“陈老师”。', false, true],
])('classifies the operative scope in %s', (instructions, overwrite, external) => {
  expect(assistantWorkbenchImpact(instructions)).toEqual({ overwrite, external })
})

it('blocks and preserves an overwrite request until the owner declines, including on legacy clients', async () => {
  const f = await fixture()
  const instruction = '把这份网页的标题改成紫色，改好后直接覆盖原件。'
  const original = await f.first(instruction)
  const route = `work/tasks/${original.id}`
  const modern = { 'x-acceptcat-task-execution': 'v1' }
  const task = await f.ok(route, undefined, 200, 0, undefined, modern)
  expect(task.goal).toBe(instruction)
  expect(task.workbenchJob).toMatchObject({ authorizationRequired: true, status: 'pending_device',
    chatSource: { filename: '青桐样张.html' } })
  const { requestId } = task.workbenchJob
  const setup = `${route}/workbench-setup?originals=chat-v2&edit=files-v1`
  const claim = { action: 'claim', requestId, deviceId: randomUUID() }
  expect((await f.send(setup, claim)).statusCode).toBe(403)
  expect(await f.ok('me/workbench-jobs?edit=files-v1')).toEqual([])
  expect((await f.ok(`${route}/cancel`, { expectedVersion: task.version })).status).toBe('cancelled')
  expect((await f.send(setup, claim, 0, randomUUID(), modern)).statusCode).not.toBe(200)
  expect(await f.ok('me/workbench-jobs?edit=files-v1')).toEqual([])
  expect(f.db.prepare('SELECT COUNT(*) count FROM work_executions').get()!.count).toBe(0)
  expect(f.taskCount()).toBe(1)
}, 30_000)

it('revises the latest and the quoted earlier version from the original conversation', async () => {
  const f = await fixture(), initial = await f.first()
  const old = await f.finish(initial.id, await f.claim(initial.id), '青桐样张-初稿.html', markup('purple', '长稿第一段。下一段。'))
  const modern = { 'x-acceptcat-task-execution': 'v1', 'x-acceptcat-owner-file-routing': 'semantic-v1' }
  const shorten = '再短点', key = randomUUID()
  const revision = await f.chat(shorten, undefined, 0, key, modern)
  const revisionId = revision.turn.assistantReceipt.taskId
  const { workbenchJob } = await f.ok(`work/tasks/${revisionId}`, undefined, 200, 0, undefined, modern)
  expect(workbenchJob).toMatchObject({ status: 'pending_device', instructions: shorten,
    sourceFiles: [{ id: old.file.id, version: old.file.version, sha256: old.file.sha256 }] })
  expect(workbenchJob).not.toHaveProperty('authorizationRequired')
  expect((await f.chat(shorten, undefined, 0, key, modern)).turn.assistantReceipt.taskId).toBe(revisionId)
  expect((await f.chat(shorten, old.receiptId, 0, undefined, modern)).turn.assistantReceipt.taskId).toBe(revisionId)
  const latest = await f.finish(revisionId, await f.claim(revisionId), '青桐样张-短稿.html', markup('purple', '缩短的成果。'))
  const later = await f.chat('再详细些。', old.receiptId, 0, undefined, modern)
  const laterTask = await f.task(later.turn.assistantReceipt.taskId)
  expect(laterTask.workbenchJob?.sourceFiles).toEqual([{ id: old.file.id, version: old.file.version, sha256: old.file.sha256 }])
  expect((await f.send(`research-library/files/${old.file.id}/content?version=1`)).body).toBe(markup('purple', '长稿第一段。下一段。'))
  expect((await f.send(`research-library/files/${latest.file.id}/content?version=1`)).body).toBe(markup('purple', '缩短的成果。'))
  expect(f.taskCount()).toBe(3)
}, 30_000)

it('retries a failed file run in the same task and fences the earlier request', async () => {
  const f = await fixture(), original = await f.first()
  const before = await f.task(original.id), firstRun = await f.claim(original.id)
  await f.ok(`work-execution/personal/${original.id}/report`, { ...firstRun, phase: 'failed' })
  const failed = await f.task(original.id)
  expect(failed.workbenchJob).toMatchObject({ status: 'blocked', failure: 'execution_failed' })
  const savedTask = () => JSON.parse(String(f.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(original.id)!.document))
  const failureReceipt = savedTask().workspaceSetup.automaticEdit.failureMessageId
  const key = randomUUID()
  const retry = await f.chat('重试。', failureReceipt, 0, key)
  expect(retry.turn.assistantReceipt.taskId).toBe(original.id)
  expect((await f.chat('重试。', failureReceipt, 0, key)).message.id).toBe(retry.message.id)
  expect((await f.chat('重试。', failureReceipt)).turn.assistantReceipt.taskId).toBe(original.id)
  const retried = await f.task(original.id)
  expect(retried.workbenchJob).toMatchObject({ status: 'pending_device', instructions: before.workbenchJob.instructions,
    chatSource: before.workbenchJob.chatSource })
  expect(retried.workbenchJob.requestId).not.toBe(firstRun.requestId)
  expect(savedTask().workspaceSetup.automaticEdit.authorityMessageIds).toEqual([original.messageId, retry.message.id])
  const rejected = await f.send(`work/tasks/${original.id}/workbench-setup?originals=chat-v2&edit=files-v1`, {
    action: 'claim', deviceId: firstRun.deviceId, requestId: firstRun.requestId,
  })
  expect(rejected.statusCode).toBe(409)
  const secondRun = await f.claim(original.id)
  expect(secondRun.requestId).toBe(retried.workbenchJob.requestId)
  expect(secondRun.executionId).not.toBe(firstRun.executionId)
  await f.finish(original.id, secondRun, '重试完成.html', markup('purple', '重试后的交付。'))
  expect(f.taskCount()).toBe(1)
}, 30_000)

it('continues yesterday’s exact completed file, keeps its receipt and pins the next delivery for the third version', async () => {
  const f = await fixture(), first = await f.first(), native = await f.claim(first.id)
  const firstDelivery = await f.finish(first.id, native, '青桐样张-紫.html', markup('purple', '第一版交付内容'))
  const firstTask = await f.task(first.id)
  await f.ok(`work/tasks/${first.id}/review`, { expectedVersion: firstTask.version, messageId: firstDelivery.receiptId, decision: 'accept' })
  f.yesterday(first.id, [first.messageId, first.replyId, firstDelivery.receiptId])

  const instruction = '昨天那份继续改，把标题改绿色。', key = randomUUID()
  const [request, retry] = await Promise.all([f.chat(instruction, undefined, 0, key), f.chat(instruction, undefined, 0, key)])
  expect(retry.message.id).toBe(request.message.id)
  const revisionId = request.turn.assistantReceipt.taskId
  expect(revisionId).not.toBe(first.id)
  expect(retry.turn.assistantReceipt.taskId).toBe(revisionId)
  expect(f.taskCount()).toBe(2)
  const repeated = await f.chat(instruction)
  expect(repeated.turn.assistantReceipt.taskId).toBe(revisionId)
  expect(f.taskCount()).toBe(2)
  const revisionTask = await f.task(revisionId)
  expect(revisionTask.workbenchJob).toMatchObject({ format: 'html', status: 'pending_device', instructions: instruction,
    sourceFiles: [{ id: firstDelivery.file.id, version: 1, sha256: firstDelivery.file.sha256 }] })
  expect(revisionTask.workbenchJob.requestId).not.toBe(native.requestId)
  const stored = JSON.parse(String(f.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(revisionId)!.document))
  expect(stored.workspaceSetup.original).toMatchObject({ resultTaskId: first.id, messageId: firstDelivery.receiptId })
  const exactDownload = await f.send(`research-library/files/${firstDelivery.file.id}/content?version=1`)
  expect(exactDownload.body).toBe(markup('purple', '第一版交付内容'))
  expect((await f.task(first.id)).result).toMatchObject({ messageId: firstDelivery.receiptId, accepted: true, sources: [{ locator: firstDelivery.locator }] })

  const next = await f.finish(revisionId, await f.claim(revisionId), '青桐样张-绿.html', markup('green', '第一版交付内容'))
  const third = await f.chat('把标题改成蓝色。', next.receiptId)
  const thirdTask = await f.task(third.turn.assistantReceipt.taskId)
  expect(thirdTask.workbenchJob).toMatchObject({ status: 'pending_device', instructions: '把标题改成蓝色。',
    sourceFiles: [{ id: next.file.id, version: 1, sha256: next.file.sha256 }] })
  expect(f.taskCount()).toBe(3)
  expect((await f.task(revisionId)).result.sources).toMatchObject([{ locator: next.locator }])
  await f.chat('继续。', firstDelivery.receiptId)
  expect(f.taskCount()).toBe(3)
}, 30_000)

it('does not queue duplicate runs for pending, running, failed or unreadable file work', async () => {
  const f = await fixture(), first = await f.first()
  const text = '把标题改成绿色。'
  const answer = async (response: Awaited<ReturnType<typeof f.chat>>) => {
    const detail = await f.ok(`chat/conversations/${f.conversations[0]}/messages/${response.turn.outputMessageId}/details`)
    return detail.message.text as string
  }
  expect(await answer(await f.chat(text, first.replyId))).toContain('工作台接手')
  const execution = await f.claim(first.id)
  expect(await answer(await f.chat(text, first.replyId))).toContain('已领取')
  await f.ok(`work-execution/personal/${first.id}/report`, { ...execution, phase: 'failed' })
  expect(await answer(await f.chat(text, first.replyId))).toContain('失败')
  expect(f.taskCount()).toBe(1)

  const another = await f.first()
  const delivery = await f.finish(another.id, await f.claim(another.id), '青桐样张-紫.html', markup('purple', '带授权的交付内容'))
  const outsider = await f.chat(text, delivery.receiptId, 1)
  expect(outsider.turn.assistantReceipt).toBeUndefined()
  expect(f.taskCount()).toBe(2)
  const queued = await f.chat(text, delivery.receiptId)
  const queuedId = queued.turn.assistantReceipt.taskId
  expect(queuedId).not.toBe(another.id)
  expect((await f.send(`work/tasks/${queuedId}`, undefined, 1)).statusCode).toBe(404)
  await f.ok(`research-library/files/${delivery.file.id}/withdraw`, { expectedVersion: delivery.file.version })
  const invalid = await f.task(queuedId)
  expect(invalid.workbenchJob).toMatchObject({ status: 'blocked', failure: 'authority_changed' })
  expect((await f.send(`work/tasks/${queuedId}/workbench-setup?originals=chat-v2&edit=files-v1`, {
    action: 'claim', deviceId: randomUUID(), requestId: invalid.workbenchJob.requestId,
  })).statusCode).toBe(403)
  await f.chat(text, delivery.receiptId)
  expect(f.taskCount()).toBe(3)
}, 30_000)

it('applies the original edits when the owner resolves an ambiguous file reference by number', async () => {
  const f = await fixture(), first = await f.first(), second = await f.first()
  const firstDelivery = await f.finish(first.id, await f.claim(first.id), '青桐样张-一.html', markup('purple', '第一项交付'))
  const secondDelivery = await f.finish(second.id, await f.claim(second.id), '青桐样张-二.html', markup('purple', '第二项交付'))
  f.yesterday(first.id, [first.messageId, first.replyId, firstDelivery.receiptId])
  f.yesterday(second.id, [second.messageId, second.replyId, secondDelivery.receiptId])
  const instruction = '昨天那份继续改，把标题改绿色。'
  const ambiguous = await f.chat(instruction)
  expect(ambiguous.turn.assistantReceipt).toBeUndefined()
  expect(f.taskCount()).toBe(2)
  const detail = await f.ok(`chat/conversations/${f.conversations[0]}/messages/${ambiguous.turn.outputMessageId}/details`)
  expect(detail.message.text).toContain('回复编号或名称即可')
  const state = JSON.parse(String(f.db.prepare('SELECT request_json FROM chat_turns WHERE id=?').get(ambiguous.turn.id)!.request_json))
  const selected = await f.chat('1', ambiguous.turn.outputMessageId)
  const revised = await f.task(selected.turn.assistantReceipt.taskId)
  const [expected] = [firstDelivery, secondDelivery].filter(delivery => delivery.receiptId === state.assistantContinuation.options[0].deliveryMessageId)
  expect(revised.workbenchJob).toMatchObject({ instructions: instruction, sourceFiles: [{ id: expected!.file.id, version: 1 }] })
  const stored = JSON.parse(String(f.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(revised.id)!.document))
  expect(stored.workspaceSetup.automaticEdit.authorityMessageIds).toEqual([ambiguous.message.id, selected.message.id])
  expect(f.taskCount()).toBe(3)
}, 30_000)

it('holds the selected version while the owner supplies just the missing revision instruction', async () => {
  const f = await fixture(), first = await f.first()
  const original = await f.finish(first.id, await f.claim(first.id), '青桐样张-指定.html', markup('purple', '选中的交付'))
  const request = await f.chat('这份继续改。', original.receiptId)
  expect(f.taskCount()).toBe(1)
  const detail = await f.ok(`chat/conversations/${f.conversations[0]}/messages/${request.turn.outputMessageId}/details`)
  expect(detail.message.text).toContain('改哪些地方')
  const another = await f.first()
  await f.finish(another.id, await f.claim(another.id), '青桐样张-最新.html', markup('purple', '中间收到的另一份交付'))
  const answer = await f.chat('把标题改绿色。', request.turn.outputMessageId)
  const revision = await f.task(answer.turn.assistantReceipt.taskId)
  expect(revision.workbenchJob).toMatchObject({ instructions: '把标题改绿色。',
    sourceFiles: [{ id: original.file.id, version: 1, sha256: original.file.sha256 }] })
  const stored = JSON.parse(String(f.db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(revision.id)!.document))
  expect(stored.workspaceSetup.automaticEdit.authorityMessageIds).toEqual([request.message.id, answer.message.id])
  await f.ok(`chat/conversations/${f.conversations[0]}/messages/${request.message.id}/withdraw`, { expectedVersion: 1 })
  expect((await f.task(revision.id)).workbenchJob).toMatchObject({ status: 'blocked', failure: 'authority_changed' })
}, 30_000)
