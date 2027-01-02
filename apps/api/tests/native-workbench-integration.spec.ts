import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseXml, XmlElement } from '@rgrove/parse-xml'
import vm from 'node:vm'
import ts from 'typescript'
import { afterEach, expect, it } from 'vitest'
import { readConfig } from '../src/config.js'
import { migrate, openDatabase, seed } from '../src/database.js'
import { provisionTestAccounts } from '../src/auth.js'
import { createServer } from '../src/server.js'
import { LibraryLearningWorker } from '../src/library-learning-worker.js'
import { ArchivedOutcome, FrozenOutcomeMaterialKind, OutcomeFollowUpDetail, ScopedMemorySnapshot, TaskExecutionConfig, WorkContext, WorkbenchSetupGrant, WorkspaceSetupChatOriginal, agentWordMediaType, outcomeFollowUpCapabilityHeader, outcomeFollowUpCapabilityVersion, outcomeFollowUpMaterials, taskWorkingFileLimit, workbenchHtmlEditMaxBytes } from '@research-agent-platform/contracts'

const cleanup: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const client = path.join(repo, 'clients/openim')
const loadDesktop = (name: string) => import(pathToFileURL(path.join(repo, 'integrations/deepseek-harness/desktop', name)).href)
// The installed CJS runtime is built with browser-polyfill definitions. Load its
// server-test dependencies here without requiring an isolated desktop install.
const nativeRuntime: any = { WorkContext, ScopedMemorySnapshot, TaskExecutionConfig, WorkbenchSetupGrant, WorkspaceSetupChatOriginal,
  taskWorkingFileLimit, workbenchHtmlEditMaxBytes, ArchivedOutcome, FrozenOutcomeMaterialKind, OutcomeFollowUpDetail,
  outcomeFollowUpCapabilityHeader, outcomeFollowUpCapabilityVersion, outcomeFollowUpMaterials,
  ...await loadDesktop('task-workspace.ts'), ...await loadDesktop('work-memory.ts'), ...await loadDesktop('assistant-day-workspace.ts'),
  ...await loadDesktop('team-execution.ts'), ...await loadDesktop('native-task-context.ts'), ...await loadDesktop('local-material-files.ts'),
  ...await loadDesktop('task-file-preview.ts'),
  ...await loadDesktop('device-identity.ts'),
  ...await loadDesktop('native-task-context-plugin.ts'),
  ...await loadDesktop('assistant-word-review.ts'),
  ...await loadDesktop('assistant-word-revision.ts'),
  ...await loadDesktop('assistant-word-layout.ts'),
  ...await loadDesktop('assistant-document-composer.ts'),
  ...await loadDesktop('account-profile.ts'),
  ...await loadDesktop('workbench-research-skills.ts'),
  ...await import(pathToFileURL(path.join(repo, 'packages/research-core/src/personal-preferences.ts')).href),
}
const require = createRequire(path.join(client, 'electron/main/taskDshManage.ts'))
const requireApi = createRequire(import.meta.url)
const AdmZip = requireApi('adm-zip')
const officeArchive = path.join(client, 'tools/plugins/dsh-research-workbench-0.7.2-deepchat-cordis.tgz')
const desktopPdfInstalled = (() => {
  try { return Boolean(require.resolve('pdfjs-dist/build/pdf.js')) } catch { return false }
})()
const desktopXmlInstalled = (() => {
  try { return Boolean(require.resolve('saxes')) } catch { return false }
})()

function wordDocument(title: string, body: string) {
  const zip = new AdmZip()
  zip.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'))
  zip.addFile('_rels/.rels', Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'))
  zip.addFile('word/document.xml', Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + title + '</w:t></w:r></w:p><w:p><w:r><w:t>' + body + '</w:t></w:r></w:p></w:body></w:document>'))
  return zip.toBuffer() as Buffer
}

function inspectFixtureWordDraft(bytes: Buffer) {
  const root = parseXml(new AdmZip(bytes).readAsText('word/document.xml')).root
  const body = root?.children.find(node => node instanceof XmlElement && node.name === 'w:body') as XmlElement | undefined
  if (!body) throw Error('Synthetic Word draft has no body')
  const paragraphs = body.children.flatMap(node => node instanceof XmlElement && node.name === 'w:p' ? [node.text] : [])
  return { paragraphs, sectionHeaders: [''], sectionCount: 1, figures: [], figureCount: 0, formulaCount: 0 }
}

function fourPagePdf() {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R] /Count 4 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for (let page = 1; page <= 4; page++) {
    const stream = `BT /F1 12 Tf 40 740 Td (Synthetic experiment record ${page}) Tj ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page * 2 + 3} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
  }
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(text)
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = Buffer.byteLength(text)
  return Buffer.from(`${text}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

class FixtureWindow {
  static fromWebContents = () => ({})
  private data = ''
  async loadURL(url: string) {
    const html = Buffer.from(url.split(',', 2)[1]!, 'base64').toString()
    expect(html).toContain(`content="default-src 'none'"`)
    expect(html).not.toContain('<script')
    this.data = /<div id="figure-data" hidden>([^<]*)<\/div>/u.exec(html)![1]!
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  }
  readonly webContents = {
    executeJavaScriptInIsolatedWorld: async (world: number, [{ code }]: [{ code: string }]) => {
      expect(world).toBe(1001)
      const expected: { nodes: string[]; width: number; height: number }[] = JSON.parse(this.data)
      let index = 0
      const makeCanvas = () => {
        const figure = expected[index++]!
        const drawn: string[] = []
        const noop = () => {}
        const context = { fillRect: noop, beginPath: noop, roundRect: noop, fill: noop, stroke: noop, moveTo: noop, lineTo: noop,
          measureText: (text: string) => ({ width: text.length * 22 }), fillText: (text: string) => drawn.push(text) }
        const canvas = { width: 0, height: 0,
          getContext: (kind: string) => { expect(kind).toBe('2d'); return context },
          toDataURL: (type: string) => {
            expect(type).toBe('image/png')
            expect(drawn).toEqual(figure.nodes)
            expect(canvas.width).toBe(figure.width)
            expect(canvas.height).toBe(figure.height)
            const { width, height } = canvas
            const scanlines = Buffer.alloc(height * (width * 4 + 1))
            for (let y = 0; y < height; y++) scanlines.fill(Buffer.from([234 + index, 245, 250, 255]),
              y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1))
            const header = Buffer.alloc(13)
            header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
            const chunk = (name: string, bytes: Buffer) => {
              const payload = Buffer.concat([Buffer.from(name), bytes]), length = Buffer.alloc(4), checksum = Buffer.alloc(4)
              length.writeUInt32BE(bytes.length); checksum.writeUInt32BE(crc32(payload))
              return Buffer.concat([length, payload, checksum])
            }
            const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
              chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))])
            return 'data:image/png;base64,' + png.toString('base64')
          },
        }
        return canvas
      }
      return vm.runInNewContext(code, { document: {
        getElementById: (id: string) => { expect(id).toBe('figure-data'); return { textContent: this.data } },
        createElement: (tag: string) => { expect(tag).toBe('canvas'); return makeCanvas() },
      } })
    }
  }
  destroy() {}
}

// Exercise actual main-process handlers without loading Electron or installing
// client dev dependencies in Foundation CI. Only the OS host is controlled.
const compiledNativeSources = new Map<string, string>()
function nativeModule(file: string, dependencies: Record<string, unknown>, timers: ReturnType<typeof setInterval>[] = []) {
  const module = { exports: {} as any }
  let source = compiledNativeSources.get(file)
  if (source === undefined) {
    source = ts.transpileModule(readFileSync(path.join(client, 'electron/main', file), 'utf8'), {
      fileName: file + '.cts',
      compilerOptions: { module: ts.ModuleKind.Node16, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    compiledNativeSources.set(file, source)
  }
  vm.runInNewContext(source, {
    module, exports: module.exports, process, Buffer, ReadableStream, TextEncoder, TextDecoder, URL, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout,
    setInterval: (fn: () => void, ms: number) => { const timer = setInterval(fn, ms); timers.push(timer); return timer }, clearInterval,
    require: (name: string) => name in dependencies ? dependencies[name] : require(name),
  }, { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })
  return module.exports
}

async function fixture(advertiseScopedMemory = true, renderWord?: (title: string, body: string) => Buffer, bundledOffice = false, contractVersion?:string, workspaceAlias = false, learnedGuidanceModel?:NonNullable<Parameters<typeof createServer>[1]>['learnedGuidanceModel'], dshTransport?:NonNullable<Parameters<typeof createServer>[1]>['dshTransport']) {
  const root = mkdtempSync(path.join(tmpdir(), 'native-workbench-integration-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  let userData = root
  if (workspaceAlias) {
    const physical = path.join(root, 'native-user-data')
    mkdirSync(physical)
    userData = path.join(root, 'native-user-data-alias')
    symlinkSync(physical, userData, 'junction')
  }
  const master = path.join(root, 'synthetic-master.key')
  writeFileSync(master, randomBytes(32).toString('hex'), { mode: 0o600 })
  const config = readConfig({ NODE_ENV: 'test', DATABASE_PATH: path.join(root, 'platform.sqlite'), BLOB_ROOT: path.join(root, 'blobs'), APP_ORIGIN: 'http://127.0.0.1:4498', LAB_CREDENTIAL_KEY_FILE: master,
    ...(learnedGuidanceModel || dshTransport ? {B3_AI_ENABLED:'1'} : {}) })
  mkdirSync(config.blobRoot)
  const db = openDatabase(config.databasePath, true)
  cleanup.push(() => db.close())
  migrate(db); seed(db, 'test')
  const password = randomBytes(24).toString('hex')
  await provisionTestAccounts(db, 'test', ['A', 'B'].map(letter => ({ memberId: `member_${letter}`, username: `native_${letter}`, password })))
  const app = createServer(config,{learnedGuidanceModel,dshTransport})
  cleanup.push(() => app.close())
  const clients: Array<{ cookie: string; csrf: string }> = []
  for (const letter of ['A', 'B']) {
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: config.origin }, payload: { username: `native_${letter}`, password } })
    expect(login.statusCode, login.body).toBe(200)
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    const session = (await app.inject({ url: '/api/v1/auth/session', headers: { cookie } })).json().data
    clients.push({ cookie, csrf: session.csrfToken })
  }
  const call = async (url: string, payload?: unknown, actor = 0, headers: Record<string, string> = {}) => app.inject({ method: payload === undefined ? 'GET' : 'POST', url: '/api/v1/' + url, headers: { origin: config.origin, cookie: clients[actor]!.cookie, 'x-csrf-token': clients[actor]!.csrf, 'idempotency-key': randomUUID(), 'x-acceptcat-work-rules': 'layers-v1', ...headers }, ...(payload === undefined ? {} : { payload: payload as any }) })
  const own = await call('chat/personal-conversation', {})
  expect(own.statusCode, own.body).toBe(200)
  const conversation = own.json().data.conversation
  const sent = await call(`chat/conversations/${conversation.id}/messages`, { text: 'SERVER VERIFIED TASK DISCUSSION', mentions: [], context: [], intent: 'chat' })
  expect(sent.statusCode, sent.body).toBe(201)
  const message = sent.json().data.message ?? sent.json().data
  const created = await call('work/tasks', { title: '合成方法比较', goal: '比较方法，汇报依据和限制', contactIds: [], agentContactId: null })
  expect(created.statusCode, created.body).toBe(201)
  const task = created.json().data
  const activated = await call(`work/tasks/${task.id}/activate`, { expectedVersion: task.version })
  expect(activated.statusCode, activated.body).toBe(200)
  // Seed the same immutable relation produced by assistant task creation. The
  // message and every subsequent read still pass actual API ACL and parsing.
  const row = db.prepare('SELECT document FROM personal_work_tasks WHERE id=?').get(task.id)!
  const doc = JSON.parse(String(row.document))
  doc.sourceConversationId = conversation.id; doc.sourceMessageId = message.id
  db.prepare('UPDATE personal_work_tasks SET document=? WHERE id=?').run(JSON.stringify(doc), task.id)
  expect((await call('me/memories', { topic: '汇报习惯', scope: 'general', content: 'PRIVATE APPLICABLE HABIT' })).statusCode).toBe(201)
  expect((await call('me/memories', { topic: ' unrelated-topic ', scope: 'topic', content: 'UNRELATED PRIVATE HABIT' })).statusCode).toBe(201)
  const scoped = await app.inject({ method: 'PUT', url: '/api/v1/me/scoped-memory', headers: {
    cookie: clients[0]!.cookie, origin: config.origin, 'x-csrf-token': clients[0]!.csrf, 'idempotency-key': randomUUID(),
  }, payload: { title: '合成方法比较', text: 'PRIVATE SCOPED METHOD NOTE', kind: 'note', status: 'active' } })
  expect(scoped.statusCode, scoped.body).toBe(200)
  const target = { kind: 'personal', taskId: task.id }
  const handlers = new Map<string, (...args: any[]) => Promise<any>>()
  const sessions = new Map<string, string>(), events: any[] = [], rpcCalls: string[] = [], businessCalls: any[] = [], selected: string[] = [], timers: ReturnType<typeof setInterval>[] = []
  const prompts: any[] = []
  let route = `#/dsh?task=${task.id}&taskKind=personal`, running = false, valid = true, currentActor = 0
  const faults: { url: string; status: number }[] = []
  let permissionMode = 'workspace-write'
  const work = path.join(root, 'work'); mkdirSync(work)
  const material = path.join(root, 'selected-material.txt'); writeFileSync(material, 'VERIFIED MATERIAL CONTENT')
  let picker = [work]
  type Reply = { status: number; body: string | Buffer; headers?: Record<string, unknown> }
  const request = (resolve: (body: string | undefined, headers: Record<string, string>) => Promise<Reply> | Reply) => {
    const req = new EventEmitter() as any, headers: Record<string, string> = {}
    req.setHeader = (key: string, value: string) => { headers[key.toLowerCase()] = value }
    req.abort = () => {}
    req.end = (body: string | undefined) => { void Promise.resolve().then(async () => {
      try { const value = await resolve(body, headers), response = new EventEmitter() as any; response.statusCode = value.status; response.headers = value.headers ?? {}; req.emit('response', response); response.emit('data', Buffer.from(value.body)); response.emit('end') }
      catch (error) { req.emit('error', error) }
    }) }
    return req
  }
  const account = {
    metadata: { memberId: 'member_A', protocol: 'openai-completions', enabled: true, provider: 'deepseek',
      fingerprint: 'synthetic-model-configuration', model: 'deepseek-v4-flash' },
    identity: 'a'.repeat(64), lease: 'synthetic-lease', csrf: clients[0]!.csrf,
    valid: async () => { if (!valid) throw Error('account expired') },
    request: (url: string, method = 'GET') => request(async (body, headers) => {
      const queuedFault = faults[0];
      if (queuedFault && method === 'GET' && queuedFault.url === url) {
        faults.shift()
        businessCalls.push({ url, method, headers, status: queuedFault.status })
        return { status: queuedFault.status, body: '{}' }
      }
      const response = await app.inject({ method: method as any, url, headers: { ...headers, cookie: clients[currentActor]!.cookie, origin: config.origin }, ...(body ? { payload: JSON.parse(body) } : {}) })
      businessCalls.push({ url, method, headers, body: body ? JSON.parse(body) : undefined, status: response.statusCode })
      if(contractVersion&&url==='/api/v1/health/ready'){
        const body=response.json()
        return {status:response.statusCode,body:JSON.stringify({data:{...body.data,contractVersion}}),headers:response.headers}
      }
      const responseHeaders = { ...response.headers }
      if (!advertiseScopedMemory) delete responseHeaders['x-acceptcat-scoped-memory']
      return { status: response.statusCode, body: response.rawPayload, headers: responseHeaders }
    }),
  }
  const electron = {
    app: { getPath: () => userData, getAppPath: () => client }, BrowserWindow: FixtureWindow, ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: picker }) }, shell: {},
    net: { request: () => request(body => {
      const { method, payload } = JSON.parse(body!), args = payload.args.request ?? payload.args._request; rpcCalls.push(method)
      const lookup = method === 'session/state' ? args.sessionId : method === 'session/events' ? args.address.sessionId : undefined
      if (lookup !== undefined && !sessions.has(lookup)) {
        return { status: 200, body: JSON.stringify({ result: { ok: false, error: { code: 'session/not-found', message: 'Session not found' } } }) }
      }
      let value: any = {}
      if (method === 'models/catalog') value = {
        default: { provider: 'deepseek-official', model: account.metadata.model },
        routableProviders: ['deepseek-official'],
        groups: [{ id: 'deepseek-official', models: [{ id: account.metadata.model, name: 'Synthetic test model' }] }],
      }
      if (method === 'session/selectModel') value = { selected: { provider: args.provider, model: args.model, reasoningEffort: args.reasoningEffort } }
      if (method === 'workspace/create') value = { workspace: { workspaceId: args.path, title: path.basename(args.path) } }
      if (method === 'session/create') { sessions.set(args.sessionId, args.workspaceId); value = { sessionId: args.sessionId } }
      if (method === 'session/projections') value = sessions.has(args.sessionId) ? { kind: 'sequenced', asOfSeq: Math.max(0, ...events.map(event => event.seq)), values: { permissions: { currentValue: permissionMode }, workingDirectory: sessions.get(args.sessionId) } } : null
      if (method === 'session/state') value = { cursor: Math.max(0, ...events.map(event => event.seq)), active: sessions.has(args.sessionId), running, queue: [], pendingInput: [] }
      if (method === 'session/events') {
        const through = args.throughSeq ?? Math.max(0, ...events.map(event => event.seq))
        const records = events.filter(event => event.seq <= through && (args.beforeSeq === undefined || event.seq < args.beforeSeq))
        value = { cursor: through, records: records.slice(-args.maxMessages).map(event => ({ type: 'event', event })), hasMore: records.length > args.maxMessages }
      }
      if (method === 'session/list') value = { items: [...sessions.keys()].map(sessionId => ({ sessionId, running })) }
      if (method === 'session/prompt') { prompts.push(args); running = true; value = { accepted: true } }
      return { status: 200, body: JSON.stringify({ result: { ok: true, value } }) }
    }) },
  }
  const officePlugin = { name: 'dsh-research-workbench', version: '0.7.2' }
  if (bundledOffice) {
    const directory = path.join(root, 'local-dsh', 'accounts', account.identity, 'profiles', 'web', 'node_modules', officePlugin.name)
    mkdirSync(path.join(directory, 'lib', 'workbench'), { recursive: true })
    for (const file of ['package.json', 'lib/workbench/office.js']) {
      writeFileSync(path.join(directory, file), execFileSync('tar', ['-xOf', officeArchive, 'package/' + file]))
    }
  }
  const wordTemplate = nativeModule('assistantWordTemplate.ts', { 'adm-zip': AdmZip })
  const formatReview = nativeModule('workbenchFormatReview.ts', {
    'adm-zip': AdmZip,
    // This API suite can exercise task and TeX paths without desktop packages.
    ...(!desktopXmlInstalled ? { saxes: { get SaxesParser() { throw Error('Office format inspection requires the desktop XML parser') } } } : {}),
  })
  const output = nativeModule('assistantWorkbenchOutput.ts', {
    electron, './localDshRuntime': nativeRuntime, 'adm-zip': AdmZip,
    '../../../../integrations/deepseek-harness/desktop/assistant-word-layout': nativeRuntime,
    './assistantWordMath': nativeModule('assistantWordMath.ts', {}),
    './assistantWordTemplate': wordTemplate,
    '../utils/dshPlugin': { researchPlugin: officePlugin },
  })
  const localParser = (renderWord || bundledOffice) && nativeModule('../utils/localFolderParser.ts', {
    'adm-zip': AdmZip, './localFolder': { localFolderLimits: { pdfBytes: 10 * 1048576 }, localFolderFail: (code: string) => { throw Error(code) } },
  })
  const writingMaterials = nativeModule('../utils/assistantWritingMaterials.ts', {})
  const learning = nativeModule('libraryLearningManage.ts', {
    electron, './desktopAccount': {}, './localFolderManage': {}, '../utils/desktopServer': {}, '../utils/windowsOcr': {},
    '../utils/libraryLearningFiles': {}, '../utils/libraryLearningSync': {}, '../utils/assistantWritingMaterials': writingMaterials,
  })
  const bridge = nativeModule('taskDshManage.ts', {
    electron, './localDshRuntime': nativeRuntime,
    './frozenOutcomeInputs': nativeModule('frozenOutcomeInputs.ts', { './localDshRuntime': nativeRuntime }),
    '@research-agent-platform/research-skills/import': requireApi('@research-agent-platform/research-skills/import'),
    '../../../../integrations/deepseek-harness/desktop/assistant-word-layout': nativeRuntime,
    './taskExecutionConfiguration': nativeModule('taskExecutionConfiguration.ts', {}),
    './externalWorkRevision': nativeModule('externalWorkRevision.ts', {}),
    './workbenchFormatReview': formatReview,
    './libraryLearningManage': learning,
    '../utils/assistantWritingMaterials': writingMaterials,
    './localFolderManage': { authority: (event: any) => ({ contents: event.sender }),
      ...(localParser ? { parseIsolatedLocalDocument: localParser.parseLocalDocument } : {}) },
    './assistantWordTemplate': renderWord && !desktopXmlInstalled ? {
      ...wordTemplate, inspectAssistantWordDraft: inspectFixtureWordDraft,
    } : wordTemplate,
    './assistantWorkbenchOutput': { ...output, ...(renderWord ? {
      // Foundation CI does not install the desktop plug-in. Its exporter is
      // the fixture boundary; delivery still verifies a real Word package.
      renderAssistantWorkbenchOutput: async (format: string, document: {title: string; sections: {body: string}[]}) => {
        expect(format).toBe('docx')
        return renderWord(document.title, document.sections[0]!.body)
      },
    } : {}) },
    './teamLibraryManage': { teamLibraryContext: () => { throw Error('No Git library requested') } },
    '../utils/localLibrary': { localLibraryPaths: async () => [], personalLibraryPaths: async () => [] },
  }, timers)
  let workbenchEnabled = true
  const connection = () => ({ account, session: {}, origin: 'http://127.0.0.1:9', workbenchReady: workbenchEnabled && relay.workbenchReady() })
  const hooks = bridge.registerTaskDshBridge(async () => connection(), async (id: string) => { selected.push(id) })
  cleanup.push(() => timers.forEach(clearInterval))
  const event = { sender: { getURL: () => 'http://renderer.invalid/' + route } }
  const ipc = (name: string, ...args: any[]) => handlers.get(name)!(event, target, ...args)
  const htmlSource = (sessionId: string, seq: number, preview: boolean) =>
    hooks.conversationFile(event, connection(), 'source', sessionId, seq, preview ? 'preview' : 'describe', account.valid)
  const poll = () => handlers.get('local-dsh-run-pending-assistant-workbench-jobs')!(event, 'member_A')
  const confirmLegacy=(taskId:string,version:number,requestId:string)=>handlers.get('task-dsh-legacy-assistant-confirm')!(event,taskId,version,requestId)
  const relayModule = nativeModule('localDshAccount.ts', {
    electron, './localDshRuntime': nativeRuntime, './localFolderManage': {}, './windowManage': {}, './desktopAccount': {}, '../utils/desktopServer': {},
  })
  const relay = await relayModule.createDshRelay(account, hooks)
  cleanup.push(() => relay.close())
  const listeners: Record<string, (...args: any[]) => any> = {}, registrations: any[] = [], plugin: any = {}, warnings: string[] = []
  const tools = new Map<string, any>(); let toolGuard: (input: unknown) => string | undefined
  vm.runInNewContext(nativeRuntime.nativeTaskContextPlugin.replace(/export const name/, 'const name').replace(/export function apply/, 'function apply') + '\nplugin.apply=apply;', { plugin, Map, Promise, AbortSignal, setTimeout, clearTimeout, process: { env: { ACCEPTCAT_DSH_TOKEN: relay.secret } }, fetch })
  plugin.apply({ inject: (names: string[], callback: any) => {
    if (names.includes('systemPrompt')) callback({ effect: (fn: any) => fn(), systemPrompt: { context: (entry: any) => registrations.push(entry) } })
    if (names.includes('tools')) callback({ effect: (fn: () => () => void) => cleanup.push(fn()), tools: {
      guard: (guard: typeof toolGuard) => { toolGuard = guard; return () => {} },
      register: (tool: any) => { tools.set(tool.name, tool); return () => {} },
    } })
  }, on: (name: string, fn: any) => { listeners[name] = fn }, effect: () => {}, logger: { warn: (text: string) => warnings.push(text) } }, { baseURL: relay.baseURL })
  const preStep = async (sessionId: string) => { await listeners['agent/pre-step']!({ agent: { session: { id: sessionId } } }, async () => ({ kind: 'continue' })); return registrations[0].text({ scope: { session: { id: sessionId } } }) as string }
  const assembleTools = async (id: string, names: string[]) => {
    let root: { getAll: () => { name: string }[] } | undefined
    await listeners['agent/created']!({ agent: { session: { id }, ctx: { tools: {
      restrict: () => undefined,
      setRoot: (registry: NonNullable<typeof root> & { include: (parent: unknown) => void }) => {
        registry.include({ get: (name: string) => names.includes(name) ? { name } : undefined })
        root = registry
      },
    } } } })
    return root?.getAll().map(({ name }) => name) ?? names
  }
  const feedback = async (sessionId: string, text: string, source = 'user') => {
    const event = { type: 'user/message', seq: events.length + 1, time: Date.now(), data: { id: 'native_' + randomUUID(), source: { kind: source }, content: [{ type: 'text', text }] } }
    events.push(event); listeners['session/event']!({ id: sessionId }, event)
    return preStep(sessionId)
  }
  return { root, db, config, call, target, account, ipc, htmlSource, hooks, relay, poll, confirmLegacy, events, prompts, tools, toolGuard: (input: unknown) => toolGuard(input), rpcCalls, businessCalls, selected, preStep, assembleTools, feedback, registrations, warnings, conversation, message, work, material, sessions, faults,
    set: (value: { route?: string; running?: boolean; valid?: boolean; actor?: number; picker?: string[]; workbenchEnabled?: boolean; permissionMode?: string }) => { if (value.route !== undefined) route = value.route; if (value.running !== undefined) running = value.running; if (value.valid !== undefined) valid = value.valid; if (value.actor !== undefined) currentActor = value.actor; if (value.picker) picker = value.picker; if (value.workbenchEnabled !== undefined) workbenchEnabled = value.workbenchEnabled; if (value.permissionMode !== undefined) permissionMode = value.permissionMode },
  }
}

const editHeaders = { 'x-acceptcat-workbench-edit': 'html-v1', 'x-acceptcat-workbench-jobs': 'jobs-v1', 'x-acceptcat-task-files': 'files-v1' }

it('rejects missing coverage, unknown evidence and locations in another draft part', () => {
  const parts = [
    { part: 1, section: 'Summary', heading: 'Summary', body: 'The first measurement was 8 ms.', figures: [] },
    { part: 2, section: 'Method', heading: 'Method', body: 'Compare the original records.', figures: [] },
  ]
  const checks = { scope: 'Checked', structure: 'Checked', evidence: 'Checked', quantitative: 'Checked', figures: 'No figures' }
  const parse = (input: unknown) => nativeRuntime.parseAssistantWordReview(JSON.stringify(input), parts,
    [{ id: 'E1', text: 'The original result was 80 ms.' }], [])
  const result = parse({ parts: [2, 1], checks, issues: [
    { area: 'quantitative', part: 1, anchor: 'P1.2', evidence: 'E1', correction: 'Restore the original result.' },
  ] })
  expect(result.issues[0]).toMatchObject({ anchorRef: 'P1.2', evidenceRef: 'E1', evidence: 'The original result was 80 ms.' })
  expect(() => parse({ parts: [1], checks, issues: [] })).toThrow(expect.objectContaining({
    failure: 'report_shape', diagnostics: [{ field: 'parts', problem: 'wrong_count', expected: 2, received: 1 }],
  }))
  expect(() => parse({ parts: [1, 2], checks, issues: [
    { area: 'quantitative', part: 1, anchor: 'P2.2', evidence: 'not included in evidence', correction: 'Revise.' },
  ] })).toThrow(expect.objectContaining({ failure: 'report_anchor', diagnostics: [
    { field: 'issues[0].anchor', problem: 'not_in_part', invalidLocation: 'P2.2', availableLocations: ['P1.2'] },
    { field: 'issues[0].evidence', problem: 'not_in_authorized_sources' },
  ] }))
  expect(nativeRuntime.assistantWordReviewReply({ choices: [{ finish_reason: 'stop', message: { content: [{ type: 'text', text: '{}' }] } }] }, false))
    .toEqual({ text: '{}' })
  expect(nativeRuntime.assistantWordReviewReply({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{}' }] }, true))
    .toEqual({ failure: 'report_truncated', diagnostics: [{ field: 'reply.stop', problem: 'output_limit' }] })
})

it('uses original template headings, rejects summary-only headings and accepts focused findings across all parts', () => {
  const summary = '任务概况 → 测试条件 → 操作方法 → 主要结果 → 复核记录。'
  const excerpt = '# 任务概况\n## 设备清单\n# 测试条件\n# 操作方法\n1. 打开设备。\n1.1 读取传感器。'
  const evidence = [{id:'E1',text:summary},{id:'E2',text:excerpt},{id:'E3',text:'原件测量值是 8.0 ms。'},{id:'E4',text:'复核记录'}]
  const titles = nativeRuntime.assistantWordTemplateTitles([{sourceRole:'template',references:[{summary,sources:[
    {sourceRole:'template',excerpt},{sourceRole:'template',excerpt:'复核记录'},
  ]}]}],evidence)
  expect(titles.map(({title,level}:{title:string;level:number})=>[title,level])).toEqual([
    ['任务概况',1],['测试条件',1],['操作方法',1],['复核记录',1],['设备清单',2],
  ])
  expect(titles[3]).toMatchObject({id:'T4',source:'E4',origin:'source_excerpt'})
  expect(titles[0]).toMatchObject({id:'T1',source:'E2',origin:'source_excerpt'})
  const parts = Array.from({length:16},(_,index)=>({part:index+1,section:'合成部分 '+(index+1),heading:'实验标题',body:'稿件测量值是 8 ms。',figures:[]}))
  const checks={scope:'已核对目标',structure:'按适用结构',evidence:'已查原件',quantitative:'已经核对数值和单位',figures:'无插图'}
  const parse=(extra:object)=>nativeRuntime.parseAssistantWordReview(JSON.stringify({parts:parts.map(({part})=>part),checks,templateHeadings:[],issues:[],...extra}),parts,evidence,titles)
  const report=parse({templateHeadings:[{ref:'T4',part:16}],issues:Array.from({length:18},(_,index)=>({
    area:'evidence',part:index%16+1,anchor:`P${index%16+1}.3`,correction:`待核实项 ${index+1}`,
  }))})
  expect(report.issues).toHaveLength(19)
  expect(report.issues.at(-1)).toMatchObject({part:16,area:'structure',evidence:'复核记录',evidenceRef:'E4'})
  expect(()=>parse({templateHeadings:[{ref:'T5',part:2}]})).toThrow(expect.objectContaining({failure:'report_anchor',diagnostics:[{field:'templateHeadings[0].ref',problem:'not_top_level'}]}))
  expect(()=>parse({issues:[{area:'quantitative',part:1,anchor:'P1.3',evidence:'E3',observed:'8 ms',expected:'8.0 ms',correction:'修正数量'}]}))
    .toThrow(expect.objectContaining({failure:'report_shape',diagnostics:[{field:'issues[0].expected',problem:'same_value_not_a_mismatch'}]}))
})

it('requires substantive draft evidence for the main sourced comparisons and preserves exact definitions for audit', () => {
  const original = `Abstract—We test two frozen scheduling models. At 12 nominations, model A caught 8.45 and 11.26 percentage points more errors. At 12 confirmed events, it caught 3.12 and 4.25 points less. At a cap of 28 checks, retrospective substitution shifted the paired gap by 1.62 points. We observed 40 work units. Keywords: evaluation.\nWe define a recorded loss as the nonnegative excess above the limit.`
  const instructions = 'Write an evaluation document based on the attached report.'
  const acceptance = 'Preserve the conditions of each main comparison.'
  const evidence = [{id:'E1',text:original},{id:'E3',text:acceptance}]
  const context = { instructions, acceptance, coverageEvidence: nativeRuntime.assistantWordCoverageEvidence({ instructions, acceptance,
    files: [{excerpts:[{pageNumber:1,text:original}]}] }, evidence) }
  const candidates = context.coverageEvidence as {id:string;kind:string;source:string;measurements?:string[]}[]
  expect(candidates.map(({kind,source,measurements})=>({kind,source,measurements}))).toEqual([
    {kind:'requirement',source:'E3',measurements:undefined},
    {kind:'comparison',source:'E1',measurements:['8.45','11.26']},
    {kind:'comparison',source:'E1',measurements:['3.12','4.25']},
    {kind:'comparison',source:'E1',measurements:['1.62']},
    {kind:'definition',source:'E1',measurements:undefined},
  ])
  const body='固定比较两种排序。\n同为12次提名时，A多捕获8.45和11.26个百分点。\n同为12个确认事件时，A少捕获3.12和4.25个百分点。\n28次检查上限时，事后替换使差额增加1.624个百分点。\n记录损失为超出限值的非负部分。'
  const parts=[{part:1,section:'评估结果',heading:'对照结果',body,figures:[]}]
  const checks={scope:'已核对范围',structure:'已核对组织',evidence:'已核对定义',quantitative:'已核对对照',figures:'无图'}
  const coverage=[{ref:'C1',draft:['P1.4','P1.5','P1.6']},{ref:'C2',draft:['P1.4']},{ref:'C3',draft:['P1.5']},
    {ref:'C4',draft:['P1.6']},{ref:'C5',draft:['P1.7']}]
  const parse=(extra:object,draft=parts)=>nativeRuntime.parseAssistantWordReview(JSON.stringify({parts:[1],checks,issues:[],...extra}),draft,evidence,[],[],context)
  expect(parse({coverage}).issues).toEqual([])
  expect(parse({coverage}).coverage).toHaveLength(5)
  expect(()=>parse({})).toThrow(expect.objectContaining({failure:'report_shape',diagnostics:expect.arrayContaining([
    {field:'coverage.C2',problem:'missing_coverage_check'},
  ])}))
  expect(()=>parse({coverage:[...coverage.slice(0,1),{ref:'C2',draft:['P1.0']},...coverage.slice(2)]}))
    .toThrow(expect.objectContaining({failure:'report_anchor',diagnostics:[expect.objectContaining({
      field:'coverage.C2.draft',problem:'not_in_substantive_draft',invalidLocation:'P1.0',availableLocations:expect.arrayContaining(['P1.4']),
    })]}))
  expect(parse({coverage},[{...parts[0]!,body:body.replace('3.12和4.25','一些')}]).issues)
    .toEqual([expect.objectContaining({area:'quantitative',part:1,evidenceRef:'E1',correction:expect.stringContaining('3.12、4.25')})])
  expect(parse({coverage:[...coverage.slice(0,4),{ref:'C5',part:1,correction:'Restore the operational definition from the report.'}]}).issues)
    .toEqual([expect.objectContaining({area:'evidence',part:1,evidenceRef:'E1'})])
  expect(()=>parse({coverage:[...coverage.slice(0,1),{ref:'C2',outOfScope:'No explicit request for the main numbers'},...coverage.slice(2)]}))
    .toThrow(expect.objectContaining({failure:'report_shape',diagnostics:[{field:'coverage.C2',problem:'required_evidence_cannot_be_excluded'}]}))
  const limited=nativeRuntime.assistantWordCoverageEvidence({ instructions:'Write only the abstract without numerical results.', acceptance:'',
    files:[{text:original}] },evidence)
  expect(limited.filter(({kind}:{kind:string})=>kind==='comparison')).toEqual([
    expect.objectContaining({optional:true}),expect.objectContaining({optional:true}),expect.objectContaining({optional:true}),
  ])
})

it('lists required coverage in the response format and anchors each selected reference role separately', () => {
  const instructions='Write a short field assessment from the site note.'
  const facts='The inspection took place in the east tunnel.'
  const template='Start the report with a Site section.'
  const instruction='Put the findings next to their conditions.'
  const checklist='Check that the location is named.'
  const example='The south tunnel report states the scope in one opening sentence.'
  const evidence=[instructions,facts,template,instruction,checklist,example].map((text,index)=>({id:`E${index+1}`,text}))
  const coverageEvidence = nativeRuntime.assistantWordCoverageEvidence({instructions,acceptance:'',files:[{text:facts}],
    guidance:[{sourceRole:'template',references:[{sources:[{excerpt:template},{excerpt:instruction,sourceRole:'instructions'},
      {excerpt:checklist,sourceRole:'checklist'},{excerpt:example,sourceRole:'worked_example'}]}]}]},evidence)
  expect(coverageEvidence.map(({kind,source}:{kind:string;source:string})=>[kind,source])).toEqual([
    ['requirement','E1'],['facts','E2'],['template','E3'],['instructions','E4'],['checklist','E5'],['worked_example','E6'],
  ])
  const prompt = nativeRuntime.assistantWordReviewResponsePrompt(coverageEvidence,[{field:'coverage.C1',problem:'missing_coverage_check'}])
  expect(prompt).toContain('{"coverage":{')
  expect(prompt).toContain('C1(requirement)、C2(facts)、C3(template，需具体对照说明)')
  expect(prompt).toContain('C6(worked_example，需具体对照说明)')
  expect(prompt).toContain('前一回执的 coverage 形式或定位未通过')
  const parts=[{part:1,section:'Site',heading:'Site',body:'East tunnel inspection: no defects were recorded on the accessible segment.',figures:[]}]
  const checks={scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'No figures'}
  const context={instructions,acceptance:'',coverageEvidence}
  const coverage={C1:'P1.2',C2:['P1.2'],C3:{draft:['P1.0'],note:'The template calls for a Site section, which appears here.'},
    C4:{draft:['P1.2'],note:'The observation and the accessible-segment condition appear together.'},
    C5:{draft:['P1.2'],note:'The checklist requires a location, and the draft names the east tunnel.'},
    C6:{draft:['P1.2'],note:'The draft uses one opening sentence for the scope and uses the actual site.'}}
  const parse=(input:unknown)=>nativeRuntime.parseAssistantWordReview(JSON.stringify(input),parts,evidence,[],[],context)
  expect(parse({parts:[1],checks,issues:[],coverage}).coverage).toEqual(expect.arrayContaining([
    expect.objectContaining({ref:'C3',draft:['P1.0'],note:coverage.C3.note}),expect.objectContaining({ref:'C6',note:coverage.C6.note}),
  ]))
  expect(()=>parse({parts:[1],checks,issues:[]})).toThrow(expect.objectContaining({failure:'report_shape',diagnostics:expect.arrayContaining([
    {field:'coverage.C1',problem:'missing_coverage_check'},{field:'coverage.C6',problem:'missing_coverage_check'},
  ])}))
  expect(()=>parse({parts:[1],checks,issues:[],coverage:{...coverage,C6:'P1.2'}})).toThrow(expect.objectContaining({failure:'report_shape',
    diagnostics:[{field:'coverage.C6.note',problem:'expected_source_comparison'}]}))
})

it('refuses empty findings when checks call for changes, and catches missing template sections, drafting notes and figure placements', () => {
  const summary='Summary → Conditions → Results → Supporting Figures.'
  const excerpt=['Summary','Conditions','Results','Supporting Figures']
  const evidence=excerpt.map((text,index)=>({id:'E'+(index+1),text,role:'template'}))
  const titles=nativeRuntime.assistantWordTemplateTitles([{sourceRole:'template',wordSectionHeaders:excerpt,wordSectionHeadersRequired:true,
    references:[{summary,sources:excerpt.map(excerpt=>({excerpt}))}]}],evidence)
  const checks={scope:'Checked scope',structure:'Checked headings',evidence:'Checked evidence',quantitative:'Checked measurements',figures:'Checked drawings'}
  const report={parts:[1,2,3],checks,templateHeadings:[],issues:[]}
  const context={instructions:'Produce a full evaluation.',acceptance:'Deliver a readable file.',coverageEvidence:[]}
  const diagrams=[{caption:'Figure 1 Overall flow',nodes:['Read input','Produce result']},{caption:'Figure 2 Study conditions',nodes:['Select runs','Compare outcomes']}]
  const draft=[{part:1,section:'Summary',heading:'Summary',body:'A proposed evaluation of scheduling policies.',figures:[diagrams[0]]},
    {part:2,section:'Results',heading:'Results',body:'Drafting note: add source before release.\nBoth policies were measured.',figures:[]},
    {part:3,section:'Supporting Figures',heading:'Illustrations',body:'Figures 1–2 show the workflow and study conditions.',figures:[diagrams[1]]}]
  const parse=(input:unknown,parts=draft)=>nativeRuntime.parseAssistantWordReview(JSON.stringify(input),parts,evidence,titles,[],context)
  const issues = parse(report).issues
  expect(issues).toEqual(expect.arrayContaining([
    expect.objectContaining({area:'structure',evidence:'Conditions'}),
    expect.objectContaining({area:'scope',severity:'required',part:2,anchor:'Drafting note: add source before release.'}),
    expect.objectContaining({area:'figures',part:3,correction:expect.stringContaining('1 号图')}),
  ]))
  const repaired=[draft[0]!,{...draft[1]!,section:'Conditions',heading:'Conditions',body:'Both policies were measured under the same conditions.'},
    {...draft[2]!,heading:'Figures 1–2'}]
  expect(parse(report,repaired).issues).toEqual([expect.objectContaining({area:'structure',evidence:'Results'})])
  const misordered=[...repaired.slice(0,2),{...draft[2]!,heading:'Figures 1–2'},
    {part:4,section:'Results',heading:'Results',body:'The competing policies had different measured outcomes.',figures:[]}]
  expect(parse({...report,parts:[1,2,3,4]},misordered).issues).toEqual([
    expect.objectContaining({area:'structure',part:3,evidenceRef:'E3'}),expect.objectContaining({area:'structure',part:4,evidenceRef:'E4'}),
  ])
  expect(()=>parse({...report,checks:{...checks,scope:'主体范围符合要求；摘要略超出比较范围，需在摘要中改为对照。'}}))
    .toThrow(expect.objectContaining({failure:'report_shape',diagnostics:[{field:'checks.scope',problem:'unresolved_finding_missing_issue'}],
      partialReport:expect.objectContaining({partial:true,issues})}))
})

it('loads the matching learned guide before the model writes a fileless private workbench job', async()=>{
  const response=(text:string)=>({text,failure:null,inputTokens:100,outputTokens:12,elapsedMs:1})
  let choices=0
  let reviews=0
  const evidence='Begin fieldwork summaries with the location and observation period. The first section heading is Observation period.'
  const sentence = 'The report omits unverified examples.'
  const revisedBody = 'An observation has no verified duration.\n'+sentence
  const objection = {part:1,anchor:sentence,reason:'所引句子只有末尾一个句点，请按实际原文重新核对。'}
  const decisions = [{part:1,decision:'accepted',reason:'逐字核对所引句子，确实只有末尾一个句点。'}]
  const f=await fixture(true,wordDocument,false,undefined,false,async()=>{
    choices++
    if (choices === 1) return {...response(''), failure:'OUTPUT_LIMIT', finishReason:'max-tokens'}
    return response('{"use":[1],"complementary":[]}')
  }, async (_url, init)=>{
    reviews++
    const request=JSON.parse(String(init?.body))
    const payload=JSON.parse(request.messages[0].content)
    const beforeReview = JSON.parse(await readFile(path.join(f.root,'task-workspaces',f.account.identity,`personal-${f.target.taskId}.json`),'utf8'))
    const savedDraft = await readFile(path.join(beforeReview.directory,beforeReview.assistantWordDraft.name))
    expect(payload.renderedDraft).toMatchObject({filename:'合成观察简报.docx',byteLength:savedDraft.length,
      sha256:createHash('sha256').update(savedDraft).digest('hex'),paragraphs:expect.arrayContaining(['合成观察简报'])})
    expect(beforeReview).not.toHaveProperty('assistantOutput')
    const reply = (value:unknown) => Response.json({stop_reason:'end_turn',content:[
      {type:'thinking',thinking:'unsaved synthetic private text'},
      {type:'text',text:'检查结果如下：\n```json\n'+JSON.stringify(value)+'\n```'},
    ]})
    const patch = [2,5,8,9].includes(reviews)
    if (patch) {
      expect(payload).not.toHaveProperty('guidance')
      expect(payload).not.toHaveProperty('files')
      expect(payload.sourceLocations).toContainEqual(expect.objectContaining({role:'template',source:'fieldwork.md',excerpt:evidence}))
    } else expect(payload.guidance[0].references[0].sources[0].excerpt).toBe(evidence)
    expect(payload.instructions).toContain('野外观察简报')
    if (!patch || payload.parts[0].locations)
      expect(payload.parts[0].locations).toContainEqual(expect.objectContaining({id:'P1.17',kind:'heading'}))
    if (!patch) expect(request.system).toContain('C1(requirement)、C2(template，需具体对照说明)')
    if (reviews===2) {
      expect(payload.reviewFormatRetry).toMatchObject({failure:'report_shape',fields:[
        {field:'coverage.C1',problem:'missing_coverage_check'},{field:'coverage.C2',problem:'missing_coverage_check'},
      ],patchKeys:{issues:[],coverage:['C1','C2'],templateHeadings:[],fields:[]},previousPatch:{coverage:{C1:null,C2:null}}})
      return reply({coverage:{C1:'P1.2'}})
    }
    if (reviews===3) {
      expect(payload.reviewFormatRetry.fields).toContainEqual(
        expect.objectContaining({problem:'expected_review_patch_targets'}),
      )
      expect(payload.reviewFormatRetry).not.toHaveProperty('patchKeys')
    }
    if (reviews===5) {
      expect(payload.reviewFormatRetry).toMatchObject({failure:'report_shape',
        fields:[{field:'checks.quantitative',problem:'expected_note'}],patchKeys:{fields:['checks']},previousPatch:{checks:{quantitative:null}}})
      return reply({checks:{quantitative:'已核对本段出现的数量与单位。'}})
    }
    if (reviews>=7) {
      expect(payload.reviewObjections).toMatchObject([{...objection,issues:[{part:1,anchorRef:'P1.3',correction:'删除本句多余的句点。'}]}])
      expect(payload.parts[0].body).toBe(revisedBody)
      expect(request.system).toContain('objectionDecisions')
    }
    if (reviews===8 || reviews===9) {
      expect(payload.reviewFormatRetry).toMatchObject({
        failure:reviews===8?'report_shape':'report_truncated',
        fields:[{field:'objectionDecisions',problem:'missing_objection_decisions'}],patchKeys:{fields:['objectionDecisions']},
      })
      if (reviews===8) return Response.json({stop_reason:'max_tokens',content:[{type:'text',text:'{'}]})
      expect(payload.reviewFormatRetry.previousReplyDiagnostics).toEqual([{field:'reply.stop',problem:'output_limit'}])
      return reply({objectionDecisions:decisions})
    }
    if (reviews!==3) expect(payload).not.toHaveProperty('reviewFormatRetry')
    const heading = payload.templateHeadingEvidence.find((item:{title:string;level:number})=>item.title==='Observation period'&&item.level===1)
    const finding = (quote:string, correction:string) => {
      const id = payload.parts[0].locations.find((loc:{text:string})=>loc.text.includes(quote)).id
      return {area:'evidence',part:1,anchor:id,evidence:id,correction,explanation:'provider extra field'}
    }
    const report={ parts:[1],
      ...(reviews===1 ? {} : {coverage:{C1:'P1.2',C2:{draft:['P1.2'],note:'模板要求在报告开头说明观察时段，本段提供时段信息。'}}}),
      checks:{scope:'观察简报在要求范围内。',structure:'对照模板一级标题 Observation period。',evidence:'只使用本轮的模板体例。',
        quantitative:reviews===4?null:'已核对本段出现的数量与单位。'.repeat(30),figures:'委托与稿件均无图示。',providerExtra:true},
      templateHeadings:[{ref:heading.id,part:1}],
      issues:[3,4].includes(reviews)?[finding('24 hours','删除没有任务原件支持的 24 小时时长，注明有待核对。')]:
        reviews===6?[finding(sentence,'删除本句多余的句点。')]:[], verdict:'report'}
    return reply(report)
  })
  const model=await f.call('me/model-configurations',{name:'Synthetic',provider:'deepseek',model:'deepseek-flash',enabled:true,apiKey:'synthetic'})
  expect(model.statusCode,model.body).toBe(201)
  Object.assign(f.account.metadata,(await f.call('local-dsh/configuration')).json().data)
  const source=await f.call(`library-learning/sources/${randomUUID()}/sync`,{expectedVersion:0,name:'Synthetic writing guide',
    upserts:[{id:'fieldwork',revision:'a'.repeat(64),relativePath:'fieldwork.md',text:evidence}],removeIds:[]})
  expect(source.statusCode,source.body).toBe(200)
  const learner=new LibraryLearningWorker(f.db,f.config,Date.now,async()=>response(JSON.stringify({sourceKind:'guidance',skills:[{
    sourceRole:'template',title:'Fieldwork summary',description:'Outline an observation summary.',appliesWhen:'Preparing a fieldwork report.',
    guidelines:['Give the location and period first under Observation period.'],examples:[],references:[{title:'Approved opening',text:evidence}],evidence,
  }]})))
  expect(await learner.tick()).toBe(true)
  const sent=await f.call(`chat/conversations/${f.conversation.id}/agent-messages`,{
    text:'帮我做一份 Word 文档，主题为野外观察简报。请把做好的 .docx 文件发回这里。',
  },0,delegationHeaders)
  expect(sent.statusCode,sent.body).toBe(201)
  const [{taskId}]=(await f.call('me/workbench-jobs?edit=files-v1')).json().data
  f.target.taskId=taskId
  f.set({route:'#/chat'})
  await expect.poll(()=>f.relay.workbenchReady()).toBe(true)
  await f.poll()
  expect(f.prompts).toHaveLength(1)
  const {sessionId}=f.prompts[0]
  const context=await f.preStep(sessionId)
  expect(context).toContain('仅供参考的资料数据')
  expect(context).toContain(evidence)
  expect(context).toContain('fieldwork.md')
  expect(await f.preStep('acceptcat-unmanaged')).not.toContain(evidence)
  const tools=JSON.parse(await f.tools.get('acceptcat_workbench_sources').execute({},{agent:{session:{id:sessionId}}}))
  expect(tools.files).toEqual([])
  expect(tools.learnedGuidance[0].references[0].sources[0]).toMatchObject({excerpt:evidence})
  expect(choices).toBe(2)
  const exec={agent:{session:{id:sessionId}},signal:new AbortController().signal}
  const stage=async(wordDraft:unknown)=>{
    await f.preStep(sessionId)
    return f.tools.get('acceptcat_workbench_write').execute({wordDraft},exec)
  }
  await stage({action:'start',title:'合成观察简报',outline:[{section:'Intro',goal:'交代地点和观察时段。'}]})
  await stage({action:'review'})
  await stage({action:'append',part:1,body:'An observation took 24 hours.\n'+sentence})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'unavailable',failure:'report_shape',
    diagnostics:[{field:'coverage.C1',problem:'missing_coverage_check'},{field:'coverage.C2',problem:'missing_coverage_check'}]})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'unavailable',failure:'report_shape',
    diagnostics:[{problem:'expected_review_patch_targets'}]})
  // Fixing the title must reduce the number of open findings before the next revision.
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'revise',issues:[{part:1,findings:expect.arrayContaining([
    expect.objectContaining({area:'structure',evidence:'Observation period'}),
    expect.objectContaining({area:'evidence',anchorRef:'P1.2'}),
  ])}]})
  await stage({action:'revise',changes:[{part:1,section:'Observation period'}]})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'unavailable',failure:'report_shape',
    diagnostics:[{field:'checks.quantitative',problem:'expected_note'}]})
  const repairedReview = JSON.parse(await stage({action:'finish'}))
  expect(repairedReview,JSON.stringify(repairedReview)).toMatchObject({review:'revise',issues:[{area:'evidence',part:1,anchorRef:'P1.2'}]})
  await stage({action:'revise',changes:[{part:1,patches:[{oldText:'took 24 hours',newText:'has no verified duration'}]}]})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'revise',issues:[{area:'evidence',part:1,anchorRef:'P1.3'}]})
  const document = {title:'合成观察简报',sections:[{title:'Observation period',group:'Observation period',body:revisedBody}]}
  const reviewDraft = {document,parts:[{sectionIndex:1,start:0,end:revisedBody.length,figures:[]}]}
  await expect(f.hooks.taskReview(sessionId,reviewDraft,exec.signal,[{...objection,anchor:'The disputed sentence does not occur.'}]))
    .rejects.toThrow('引文无法在指定段核实')
  await expect(f.hooks.taskReview(sessionId,{...reviewDraft,document:{...document,title:'另一份文稿'}},exec.signal,[objection]))
    .resolves.toMatchObject({status:'revise'})
  expect(reviews).toBe(6)
  await stage({action:'revise',changes:[{part:1,objection:{anchor:objection.anchor,reason:objection.reason}}]})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'unavailable',failure:'report_shape',
    diagnostics:[{field:'objectionDecisions',problem:'missing_objection_decisions',expected:1}]})
  await expect(f.hooks.taskOutput(sessionId,document)).rejects.toThrow('全文审稿')
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({review:'unavailable',failure:'report_truncated'})
  expect(JSON.parse(await stage({action:'finish'}))).toMatchObject({filename:'合成观察简报.docx',review:{attempts:9,revisedParts:[1]}})
  expect(reviews).toBe(9)
  const audit = JSON.parse(await readFile(path.join(f.root,'task-workspaces',f.account.identity,`personal-${taskId}.json`),'utf8'))
  expect(audit.assistantWordReview.entries[0]).toMatchObject({failure:'report_shape',
    diagnostics:[{field:'coverage.C1',problem:'missing_coverage_check'},{field:'coverage.C2',problem:'missing_coverage_check'}]})
  const [disputed, incomplete, truncated, accepted] = audit.assistantWordReview.entries.slice(-4)
  expect(disputed).toMatchObject({result:'revise'})
  expect(incomplete).toMatchObject({result:'unavailable',changedParts:[],objections:[objection]})
  expect(truncated).toMatchObject({result:'unavailable',failure:'report_truncated',changedParts:[],objections:[objection]})
  expect(accepted).toMatchObject({result:'pass',draft:disputed.draft,partDigests:disputed.partDigests,changedParts:[],
    rulesFingerprint:expect.stringMatching(/^[a-f0-9]{64}$/),objections:[objection],report:{objectionDecisions:decisions}})
  expect(audit.assistantOutput.sha256).toBe(accepted.renderedSha256)
  expect(accepted.renderedSha256).toBe(audit.assistantWordDraft.sha256)
  expect(incomplete.renderedSha256).toBe(accepted.renderedSha256)
  expect(Buffer.byteLength(JSON.stringify(audit.assistantWordReview))).toBeLessThan(nativeRuntime.assistantWordReviewMaxAuditBytes)
  expect(JSON.stringify(audit)).not.toContain('synthetic private text')
  const reviewedDocument={title:document.title,sections:document.sections.map(({title,body,group})=>({title,body,group}))}
  await expect(f.hooks.taskOutput(sessionId,reviewedDocument)).resolves.toMatchObject({filename:'合成观察简报.docx'})
  const rule=await f.call('personal/work-rules',{kind:'rule',title:'观察简报后续要求',content:'标记样本的观察时段。',recordId:null,expectedVersion:0,action:'save'})
  expect(rule.statusCode,rule.body).toBe(200)
  await expect(f.hooks.taskOutput(sessionId,reviewedDocument)).rejects.toThrow('通过审稿的 Word 草稿或使用的原件、任务要求已变化')
  expect((await readFile(path.join(audit.directory,audit.assistantWordDraft.name))).length).toBeGreaterThan(0)
})

it('requires task-page confirmation for a pending assistant job on a 0.77 service and resumes the same request',async()=>{
  const f=await fixture(true,undefined,false,'0.77.0')
  const sent=await f.call(`chat/conversations/${f.conversation.id}/agent-files`,{
    filename:'legacy.html',mediaType:'text/html',contentBase64:Buffer.from('<h1>合成原稿</h1>').toString('base64'),
    text:'把这个网页的标题改成“阶段成果”，其他地方别动。',
  },0,editHeaders)
  expect(sent.statusCode,sent.body).toBe(201)
  const [{taskId,requestId}]=(await f.call('me/workbench-jobs?edit=html-v1')).json().data
  const {data:task}=(await f.call(`work/tasks/${taskId}`,undefined,0,editHeaders)).json()
  await expect.poll(()=>f.relay.workbenchReady()).toBe(true)
  f.set({route:'#/chat'})
  await f.poll()
  expect(f.prompts).toHaveLength(0)
  await expect(f.confirmLegacy(taskId,task.version,requestId)).rejects.toThrow('对应任务')
  f.set({route:`#/workbench?task=${taskId}`})
  await expect(f.confirmLegacy(taskId,task.version+1,requestId)).rejects.toThrow('任务版本')
  await f.confirmLegacy(taskId,task.version,requestId)
  expect(f.prompts).toHaveLength(1)
  await f.poll()
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].requestId).toBe(requestId)
})
const delegationHeaders = { ...editHeaders, 'x-acceptcat-file-delegation': 'files-v1' }

it.skipIf(!desktopPdfInstalled || !desktopXmlInstalled || !existsSync(officeArchive))('reads the full authorized PDF and returns every staged Word paragraph to the original chat', async () => {
  type ReviewPayload = { instructions: string; acceptance: string; files: unknown[]; coverageEvidence: { id: string; kind: string; excerpt: string }[];
    parts: { part: number; body: string; section: string; figures: unknown[] }[] }
  const reviewed: ReviewPayload[] = []
  const f = await fixture(true, undefined, true, undefined, false, undefined, async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    expect(request).toMatchObject({ stream: false, thinking: { type: 'disabled' } })
    expect(request).not.toHaveProperty('tools')
    expect(request.system).toContain('renderedDraft 来自已保存的 Word 本体')
    expect(request.system).toContain('起草批注、审稿对照表、自查记录或交付说明')
    const payload: ReviewPayload = JSON.parse(request.messages[0].content)
    reviewed.push(payload)
    expect(payload.coverageEvidence).toEqual([expect.objectContaining({kind:'requirement',excerpt:expect.stringContaining('可复核的流程示意图')}),
      expect.objectContaining({kind:'facts',excerpt:expect.stringContaining('Synthetic experiment record 1')})])
    const issues = reviewed.length === 1 ? [
      { area: 'quantitative', part: 4, anchor: '第四组记录', evidence: 'Synthetic experiment record 4',
        correction: '第四组要与原件记录号四对应，避免不受支持的第七组编号。' },
      { area: 'evidence', part: 4, anchor: '第四组来自第3页', evidence: 'Synthetic experiment record 4',
        correction: '把第四组记录的出处改为原件第4页。' },
      { area: 'structure', part: 4, anchor: '第四组记录', evidence: 'Synthetic experiment record 4',
        correction: '这段有两个句号，应改为一个。', textCount: { quote: '第四组记录', token: '。', observed: 2, expected: 1 } },
    ] : []
    const coverage = payload.coverageEvidence.map(({id},index) => ({ref:id,
      draft:['本报告汇总原件的四组实验记录。','逐页读取编号和记录。','第四组记录','图7　合成流程'],
      ...(reviewed.length === 1 && index === 0 ? {note:'仍需补充适用场景。'} : {})}))
    const report = { parts: payload.parts.map(({ part, body }) => ({ part, anchor: body.slice(0, 8) })),
      checks: { scope: '核对摘要、方法、结果和流程图。', structure: '核对方法与结果一级标题及其小节。',
        evidence: '核对了原始四页记录号。', quantitative: '将报告分组编号与原始记录号逐一对应。', figures: '两幅实际图示分别对应图7与图9。' },
      templateHeadings: [], issues, coverage }
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(report) }] })
  })
  expect((await f.call('me/model-configurations', { name: 'Synthetic review owner model', provider: 'deepseek', model: 'deepseek-flash', enabled: true, apiKey: 'synthetic' })).statusCode).toBe(201)
  Object.assign(f.account.metadata, (await f.call('local-dsh/configuration')).json().data)
  const conversation = `chat/conversations/${f.conversation.id}`
  const sent = await f.call(conversation + '/agent-files', {
    filename: 'experiment-input.pdf', mediaType: 'application/pdf', contentBase64: fourPagePdf().toString('base64'),
    text: '帮我根据这篇材料写一份实验报告，包含摘要、方法、结果和可复核的流程示意图。写好之后把 Word 文档发给我。',
  }, 0, delegationHeaders)
  expect(sent.statusCode, sent.body).toBe(201)
  const [{ taskId, requestId }] = (await f.call('me/workbench-jobs?edit=files-v1')).json().data
  f.target.taskId = taskId
  const taskPath = 'work/tasks/' + taskId
  const legacy = (await f.call(taskPath, undefined, 0, delegationHeaders)).json().data
  expect(legacy.title).toBe('撰写实验报告')
  expect(legacy.workbenchJob).not.toHaveProperty('sourcePdfPages')
  expect(legacy.workbenchJob).not.toHaveProperty('chatSourceExcerpts')
  const task = (await f.call(taskPath, undefined, 0, { ...delegationHeaders, 'x-acceptcat-workbench-source-read': 'local-v1' })).json().data
  expect(task.workbenchJob.sourcePdfPages).toEqual([])
  f.set({ route: '#/chat' })
  await expect.poll(() => f.relay.workbenchReady()).toBe(true)
  await f.poll()
  expect(f.prompts).toHaveLength(1)
  const { sessionId } = f.prompts[0]
  const exec = { agent: { session: { id: sessionId } }, signal: new AbortController().signal }
  await f.preStep(sessionId)
  const result = JSON.parse(await f.tools.get('acceptcat_workbench_sources').execute({}, exec))
  expect(result.files[0]).toMatchObject({ filename: 'experiment-input.pdf', pageCount: 4, pagesWithoutText: [],
    excerpts: Array.from({ length: 4 }, (_, index) => ({ pageNumber: index + 1, text: `Synthetic experiment record ${index + 1}` })) })
  const title = '合成实验报告'
  const paragraphs = Array.from({ length: 5 }, (_, index) => `段落 ${index + 1}。` + '合成正文。'.repeat(360))
  paragraphs[0] = '本报告汇总原件的四组实验记录。' + paragraphs[0]
  paragraphs[1] = '逐页读取编号和记录。' + paragraphs[1]
  paragraphs[3] = '第四组记录对应原件记录号四；第四组来自第4页。' + paragraphs[3]
  const stage = async (wordDraft: unknown) => {
    await f.preStep(sessionId)
    return f.tools.get('acceptcat_workbench_write').execute({ title, wordDraft }, exec)
  }
  const outline = [
    { section: '摘要', goal: '概括实验目的。' },
    { section: '方法与结果', heading: '实验方法', goal: '写出实验方法。' },
    { section: '方法与结果', heading: '实验方法', goal: '补充执行条件。' },
    { section: '方法与结果', heading: '量化结果', goal: '记录原件能够支持的结果。' },
    { section: '流程示意', goal: '绘制两张有依据的示意图。' },
  ]
  await stage({ action: 'start', title, outline })
  await stage({ action: 'review' })
  for (const [index, body] of paragraphs.entries()) {
    const item = outline[index]!
    if (index === 2) {
      const url = `/api/v1/${taskPath}`
      const businessStart = f.businessCalls.length, rpcStart = f.rpcCalls.length
      f.faults.push({ url, status: 503 })
      expect(await f.preStep(sessionId)).toContain('当前第 3 段')
      expect(f.businessCalls.slice(businessStart).map(({url,status}) => [url,status])).toEqual([[url,503],[url,200]])
      expect(f.rpcCalls.slice(rpcStart)).not.toContain('session/projections')
      const authStart = f.businessCalls.length
      f.faults.push({ url, status: 403 })
      await expect(f.preStep(sessionId)).rejects.toMatchObject({ status: 403 })
      expect(f.businessCalls.slice(authStart).map(({status})=>status)).toEqual([403])
      expect(f.toolGuard({ agent: exec.agent, name: 'acceptcat_workbench_write' })).toBeTruthy()
    }
    await stage({ action: 'append', part: index + 1, body: `## ${item.heading ?? item.section}\n\n${index === 3 ? body.replace('记录号四', '记录号七').replace('来自第4页','来自第3页') : body}`,
      ...(index===outline.length-1 ? { figures: [
        { caption: '图7　合成流程', nodes: ['原件数据', '核对依据', '形成记录'] },
      ] } : {}) })
  }
  await stage({ action: 'append', part: outline.length, figures: [{ caption: '图9　复核流程', nodes: ['读取记录', '检查原件'] }] })
  const first = JSON.parse(await stage({ action: 'finish' }))
  expect(first).toMatchObject({ review: 'revise', issues: [{ part: 4, findings: [{area:'quantitative'}, {area:'evidence'}] }],
    diagnostics: expect.arrayContaining([expect.objectContaining({problem:'quoted_count_scope_not_found'}),
      expect.objectContaining({problem:'unresolved_finding_requires_correction'})]) })
  const readBinding = async () => JSON.parse(await readFile(path.join(f.root,'task-workspaces',f.account.identity,`personal-${taskId}.json`),'utf8'))
  const before = await readBinding()
  expect(before).not.toHaveProperty('assistantOutput')
  expect(before.assistantWordReview.entries[0]).toMatchObject({ draft: expect.stringMatching(/^[a-f0-9]{64}$/), result: 'revise', report:{partial:true} })
  await expect(f.hooks.taskOutput(sessionId, { title, body: 'Unreviewed bypass' })).rejects.toThrow('全文审稿')
  await stage({ action: 'revise', changes: [{ part: 4, patches: [{oldText:'记录号七',newText:'记录号四'},{oldText:'来自第3页',newText:'来自第4页'}] }] })
  expect(JSON.parse(await stage({ action: 'finish' }))).toEqual({ filename: title + '.docx', review: { attempts: 2, revisedParts: [4], sections: 4 } })
  expect(reviewed).toHaveLength(2)
  expect(reviewed[0]!.instructions).toContain('实验报告')
  expect(reviewed[0]!.files).toEqual(result.files)
  expect(reviewed[0]!.parts[3]!.body).toContain('记录号七')
  expect(reviewed[1]!.parts[3]!.body).toContain('记录号四')
  expect(reviewed[1]!.parts.filter(item => item.part !== 4)).toEqual(reviewed[0]!.parts.filter(item => item.part !== 4))
  const after = await readBinding()
  expect(after.assistantWordReview.entries.map((entry: {result: string}) => entry.result)).toEqual(['revise', 'pass'])
  expect(after.assistantOutput.reviewedDraft).toBe(after.assistantWordReview.entries[1].draft)
  expect(after.assistantWordReview.entries[1].draft).not.toBe(after.assistantWordReview.entries[0].draft)
  f.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user-rpc', rpcId: requestId } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  f.set({ running: false })
  await expect.poll(async () => (await f.call('work-execution/personal/' + taskId)).json().data.execution.phase,
    { interval: 250, timeout: 7500 }).toBe('finished')
  await f.poll()
  const completed = (await f.call(taskPath, undefined, 0, delegationHeaders)).json().data
  expect(completed).toMatchObject({ status: 'awaiting_review', result: { sources: [{ label: title + '.docx' }] } })
  const [, fileId] = completed.result.sources[0].locator.split(':')
  const download = await f.call('research-library/files/' + fileId + '/content?version=1')
  expect(download.statusCode).toBe(200)
  const docx = new AdmZip(download.rawPayload)
  const xml = docx.readAsText('word/document.xml')
  const text = [...xml.matchAll(/<w:t[^>]*>(.*?)<\/w:t>/gu)].map(([, paragraph]) => paragraph)
  expect(text.slice(0, 11)).toEqual([title, '摘要', paragraphs[0], '方法与结果', '实验方法', paragraphs[1], paragraphs[2], '量化结果', paragraphs[3], '流程示意', paragraphs[4]])
  expect(docx.getEntries().filter((entry: {entryName: string}) => entry.entryName.startsWith('word/media/') && !entry.entryName.endsWith('/'))).toHaveLength(2)
  const relationships = docx.readAsText('word/_rels/document.xml.rels')
  for (const [index, caption, height] of [[1, '图7　合成流程', 250], [2, '图9　复核流程', 166]] as const) {
    const png = docx.readFile(`word/media/assistant-figure-${index}.png`)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([880, height])
    expect(relationships).toContain(`Target="media/assistant-figure-${index}.png"`)
    expect(xml.indexOf(`r:embed="rIdAssistantFigure${index}"`)).toBeGreaterThan(xml.indexOf('流程示意'))
    expect(xml).toContain(`>${caption}</w:t>`)
  }
  expect(xml).not.toContain('工作台生成的结构示意')
  const message = (await f.call(`${conversation}/messages/${completed.result.messageId}/details`)).json().data
  expect(message.replyTo.messageId).toBe(sent.json().data.message.id)
}, 40000)

it.each([false, true])('previews the exact native authorization, starts on the task route and reopens the same session (workspace alias: %s)', async workspaceAlias => {
  const f = await fixture(true, undefined, false, undefined, workspaceAlias)
  const taskId = f.target.taskId
  f.set({ route: '#/workbench?task=' + taskId + '&taskKind=personal' })
  const preview = await f.ipc('task-dsh-execution-preview')
  expect(preview).toMatchObject({ device: expect.any(String), directory: expect.any(String),
    goal: '比较方法，汇报依据和限制', version: expect.any(Number), fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(f.sessions.size).toBe(0)
  expect(f.prompts).toHaveLength(0)
  const requestId = randomUUID()
  await expect(f.ipc('task-dsh-prompt', 'Unconfirmed', requestId)).rejects.toThrow('预览并确认')
  await expect(f.ipc('task-dsh-execute', 'Compare methods', requestId, { ...preview, version: preview.version - 1 })).rejects.toThrow('重新预览')
  expect(f.sessions.size).toBe(0)
  f.set({ permissionMode: 'danger-full-access' })
  await expect(f.ipc('task-dsh-execute', 'Compare methods', requestId, preview)).rejects.toThrow('工作目录写入权限')
  expect(f.businessCalls.some(call => call.url.endsWith('/claim'))).toBe(false)
  expect(f.prompts).toHaveLength(0)
  f.set({ permissionMode: 'workspace-write' })
  const receipt = await f.ipc('task-dsh-execute', 'Compare methods', requestId, preview)
  expect(receipt).toMatchObject({ requestId, phase: 'claimed' })
  expect(f.businessCalls.find(call => call.url.endsWith('/claim'))?.body)
    .toMatchObject({ requestId, expectedVersion: preview.version })
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].content[0].text).toContain('Compare methods')
  const state = await f.ipc('task-dsh-status')
  f.set({ route: '#/dsh?task=' + taskId + '&taskKind=personal' })
  const reopened = await f.ipc('task-dsh-open', false)
  expect(reopened.binding.sessionId).toBe(state.binding.sessionId)
  expect(reopened.binding.directory).toBe(preview.directory)
  expect(reopened.binding.executionWorkspace.requestId).toBe(requestId)
  expect(reopened.binding.sessionHistory).toHaveLength(1)
  expect(f.sessions.size).toBe(2)
  expect(f.prompts).toHaveLength(1)
  const previewPath = path.relative(reopened.binding.directory, path.join(reopened.binding.executionWorkspace.directory, 'literal.md'))
  writeFileSync(path.join(reopened.binding.directory, previewPath), '<script>throw new Error()</script>')
  expect(await f.ipc('task-dsh-output', previewPath)).toMatchObject({
    mediaType: 'text/plain', preview: '<script>throw new Error()</script>',
  })
})

it('requires a fresh native authorization after choosing a different physical workspace', async () => {
  const f = await fixture()
  const planned = await f.ipc('task-dsh-execution-preview')
  const opened = await f.ipc('task-dsh-open', true)
  const current = await f.ipc('task-dsh-execution-preview')
  expect(current.directory).toBe(await realpath(f.work))
  expect(current.directory).toBe(opened.binding.directory)
  expect(current.fingerprint).not.toBe(planned.fingerprint)
  await expect(f.ipc('task-dsh-execute', 'Compare methods', randomUUID(), planned)).rejects.toThrow('重新预览')
  expect(f.businessCalls.some(call => call.url.endsWith('/claim'))).toBe(false)
  expect(f.prompts).toHaveLength(0)
})

it('returns a team result to the same workspace with the exact original review and keeps both submitted versions', async () => {
  const f = await fixture()
  const headers = { 'x-acceptcat-task-home': 'v1' }
  const requireStatus = async (route: string, status: number, body?: unknown) => {
    const response = await f.call(route, body, 0, headers)
    expect(response.statusCode, response.body).toBe(status)
    return response.json().data
  }
  const plan = await requireStatus('plans', 201, { labId: 'lab_synthetic', goal: 'Synthetic two-round delivery',
    unresolvedQuestions: [], proposedItems: [{ id: 'item_1', title: 'Reviewable draft', goal: 'Compare methods',
      deliverable: 'One text file', acceptanceCriteria: 'Cite the discarded method', allocation: { kind: 'self' },
      dependencies: [], inputArtifactIds: [], budget: null,
      schedule: { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null },
    }] })
  const confirmed = await requireStatus('plans/' + plan.id + '/confirm', 200, { expectedVersion: plan.version })
  Object.assign(f.target, { kind: 'research', taskId: confirmed.taskIds[0] })
  const taskPath = 'tasks/' + f.target.taskId
  const route = '#/workbench?task=' + f.target.taskId + '&taskKind=research'
  const ready = await requireStatus(taskPath, 200)
  await requireStatus(taskPath + '/start', 200, { expectedVersion: ready.task.version })
  f.set({ route })
  const original = await f.ipc('task-dsh-open', true)
  const file = path.join(original.binding.directory, 'draft.txt')
  writeFileSync(file, 'First synthetic result')
  const staged = await f.ipc('task-dsh-stage-output', 'draft.txt')
  expect((await requireStatus(taskPath, 200)).deliverables).toHaveLength(0)
  await f.ipc('task-dsh-submit', 'First result', staged)
  const submitted = await requireStatus(taskPath, 200)
  const first = submitted.deliverables[0]
  await requireStatus('deliverables/' + first.id + '/review', 200, {
    expectedVersion: first.version, expectedTaskVersion: submitted.task.version, revision: 1,
    decision: 'changes_requested', comment: 'Cite the discarded method.',
  })
  const [,firstFileId,firstFileVersion] = /^research-library:([^:]+):v(\d+):[a-f0-9]{64}$/.exec(first.sources[0].locator)!
  await f.ipc('task-dsh-import', {kind:'library',id:firstFileId,version:Number(firstFileVersion)})
  const preview = await f.ipc('task-dsh-execution-preview')
  expect(preview.inputs).toContainEqual(expect.objectContaining({ title: '当前退回修改意见' }))
  const originalMaterial=preview.materials.find((item:{kind:string;id:string;version:number})=>
    item.kind==='library'&&item.id===firstFileId&&item.version===Number(firstFileVersion))
  expect(originalMaterial).toBeDefined()
  const requestId = randomUUID()
  const run = await f.ipc('task-dsh-execute', 'Revise the same file', requestId, {...preview,materials:[originalMaterial]})
  const {binding: revised}=await f.ipc('task-dsh-status')
  expect(revised.directory).toBe(original.binding.directory)
  expect(revised.sessionHistory).toContainEqual(expect.objectContaining({sessionId:original.binding.sessionId}))
  expect(revised.executionWorkspace.requestId).toBe(requestId)
  expect(f.prompts[0].content[0].text).toContain('Cite the discarded method.')
  expect(revised.executionWorkspace.inputs).toHaveLength(1)
  expect(f.prompts[0].content[0].text).toContain(revised.executionWorkspace.inputs[0])
  expect(await readFile(path.join(revised.executionWorkspace.directory,revised.executionWorkspace.inputs[0]),'utf8')).toBe('First synthetic result')
  f.events.push({ seq: 1, time: Date.now(), type: 'user/message', data: { source: { kind: 'user-rpc', rpcId: requestId } } },
    { seq: 2, time: Date.now(), type: 'turn/end', data: { reason: { kind: 'completed' } } })
  f.set({ running: false })
  await requireStatus('work-execution/research/' + f.target.taskId + '/report', 200,
    { executionId: run.id, requestId, deviceId: run.deviceId, turnId: run.turnId, phase: 'finished' })
  const revisedFile=path.join(revised.executionWorkspace.directory,'draft.txt')
  writeFileSync(revisedFile, 'Revised synthetic result')
  await f.ipc('task-dsh-submit', 'Revised result', await f.ipc('task-dsh-stage-output', path.relative(revised.directory,revisedFile)))
  const final = await requireStatus(taskPath, 200)
  const versions = final.deliverables.sort((a: {revision: number}, b: {revision: number}) => a.revision - b.revision)
  expect(versions).toMatchObject([
    { revision: 1, summary: 'First result', sources: first.sources, review: { comment: 'Cite the discarded method.' } },
    { revision: 2, summary: 'Revised result', review: null },
  ])
  const revisedLocators=versions[1].sources.map((item:{locator:string})=>item.locator)
  expect(revisedLocators).toContain(first.sources[0].locator)
  const revisedLocator=revisedLocators.find((locator:string)=>locator!==first.sources[0].locator)
  expect(revisedLocator).toBeDefined()
  const [,revisedId,revisedVersion]=/^research-library:([^:]+):v(\d+):[a-f0-9]{64}$/.exec(revisedLocator)!
  const revisedContent=await f.call(`research-library/files/${revisedId}/content?version=${revisedVersion}`)
  expect(revisedContent.statusCode,revisedContent.body).toBe(200)
  expect(revisedContent.rawPayload.toString()).toBe('Revised synthetic result')
})

it('permits the direct team lead to delegate locally without submitting or completing the task', async () => {
  const f = await fixture()
  const headers = { 'x-acceptcat-task-home': 'v1' }
  const planResponse = await f.call('plans', { labId: 'lab_synthetic', goal: 'Synthetic quick task',
    unresolvedQuestions: [], proposedItems: [{ id: 'item_1', title: 'Research note', goal: 'List method ideas',
      allocation: { kind: 'self' }, completionMode: 'direct', deliverable: 'List ideas', acceptanceCriteria: 'Work complete',
      dependencies: [], inputArtifactIds: [], budget: null,
      schedule: { suggested: null, hardDeadline: null, committed: null, estimatedHumanHours: null, checkpoint: null },
    }] }, 0, headers)
  expect(planResponse.statusCode, planResponse.body).toBe(201)
  const plan = planResponse.json().data
  const confirmed = await f.call('plans/' + plan.id + '/confirm', { expectedVersion: plan.version }, 0, headers)
  expect(confirmed.statusCode, confirmed.body).toBe(200)
  Object.assign(f.target, { kind: 'research', taskId: confirmed.json().data.taskIds[0] })
  const taskPath = 'tasks/' + f.target.taskId
  f.set({ route: '#/workbench?task=' + f.target.taskId + '&taskKind=research' })
  const before = (await f.call(taskPath, undefined, 0, headers)).json().data.task
  expect(before.allowedActions).toContain('complete')
  expect(before.allowedActions).not.toContain('submit')
  const preview = await f.ipc('task-dsh-execution-preview')
  expect((await f.ipc('task-dsh-execute', 'List ideas', randomUUID(), preview)).phase).toBe('claimed')
  await expect(f.ipc('task-dsh-submit', 'Provisional ideas', [])).rejects.toThrow('当前任务不能提交成果')
  const after = (await f.call(taskPath, undefined, 0, headers)).json().data
  expect(after.task).toMatchObject({ status: before.status, version: before.version })
  expect(after.deliverables).toHaveLength(0)
})

it.skipIf(!existsSync(officeArchive))('delivers the title and exact body from the private Word request', async () => {
  const f = await fixture(true, undefined, true)
  const conversation = 'chat/conversations/' + f.conversation.id
  const title = '冬日星图交流会', body = '周五下午三点，一起交流冬季星图。'
  const text = `帮我做一份 Word 文档，标题写“${title}”，正文写“${body}”请把做好的 .docx 文件发回这里。`
  const sent = await f.call(conversation + '/agent-messages', { text }, 0, delegationHeaders)
  expect(sent.statusCode, sent.body).toBe(201)
  const { message } = sent.json().data
  const [{ taskId, requestId }] = (await f.call('me/workbench-jobs?edit=files-v1')).json().data
  f.target.taskId = taskId
  f.set({ route: '#/chat' })
  await expect.poll(() => f.relay.workbenchReady()).toBe(true)
  await Promise.all([f.poll(), f.poll()])
  expect(f.prompts).toHaveLength(1)
  const modelInput = f.prompts[0].content[0].text
  expect(modelInput).toContain('只需要标题和正文时使用 body')
  expect(modelInput.split(text)).toHaveLength(2)
  expect(modelInput).not.toContain('"kind":"task"')
  const { sessionId } = f.prompts[0]
  const agent = { session: { id: sessionId } }, signal = new AbortController().signal
  await f.preStep(sessionId)
  // Reproduce the old model response. Its extra heading must never reach the file.
  const result = await f.tools.get('acceptcat_workbench_write').execute({
    title, sections: [{ title: '活动通知', body }],
  }, { agent, signal })
  const filename = title + '.docx'
  expect(JSON.parse(result)).toEqual({ filename })
  f.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user-rpc', rpcId: requestId } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  f.set({ running: false })
  await expect.poll(async () => (await f.call('work-execution/personal/' + taskId)).json().data.execution.phase,
    { interval: 250, timeout: 7500 }).toBe('finished')
  await f.poll()
  await f.poll()
  const completed = (await f.call('work/tasks/' + taskId, undefined, 0, delegationHeaders)).json().data
  expect(completed).toMatchObject({ status: 'awaiting_review' })
  expect(completed.result.sources).toHaveLength(1)
  const [{ label, locator }] = completed.result.sources
  expect(label).toBe(filename)
  const [, fileId] = locator.split(':')
  const downloaded = await f.call('research-library/files/' + fileId + '/content?version=1')
  expect(downloaded.statusCode, downloaded.body).toBe(200)
  const xml = new AdmZip(downloaded.rawPayload).readAsText('word/document.xml')
  expect([...xml.matchAll(/<w:p>([\s\S]*?)<\/w:p>/gu)].map(([, paragraph]) =>
    [/<w:pStyle w:val="([^"]+)"/u.exec(paragraph!)?.[1], /<w:t[^>]*>(.*?)<\/w:t>/u.exec(paragraph!)?.[1]])).toEqual([
    ['Title', title], ['BodyText', body],
  ])
  const receiptPath = conversation + '/messages/' + completed.result.messageId
  expect((await f.call(receiptPath + '/details')).json().data).toMatchObject({
    replyTo: { messageId: message.id }, message: { text: `「${filename}」已交回，可以下载查看。` },
  })
  expect(f.businessCalls.filter(call => call.url.endsWith('/work/tasks/' + taskId + '/result'))).toHaveLength(1)
  f.set({ route: '#/dsh?task=' + taskId + '&taskKind=personal&deliveryMessage=' + completed.result.messageId })
  await f.ipc('task-dsh-open-delivery-session', completed.result.messageId)
  expect(f.selected).toEqual([sessionId])
  // Optional retained evidence comes from the real private-chat download above.
  const evidenceDirectory = process.env.DEEPCHAT_WORD_ACCEPTANCE_DIR
  if (evidenceDirectory) writeFileSync(path.join(evidenceDirectory, filename), downloaded.rawPayload)
}, 15000)

it('returns an edited Word attachment to its private chat with the same native session and separate original', async () => {
  const original = wordDocument('周一讨论', '请携带材料。')
  const revised = wordDocument('周五讨论', '请携带材料。')
  const f = await fixture(true, (title, body) => {
    expect(title).toBe('周五讨论')
    expect(body).toBe('请携带材料。')
    return revised
  })
  const conversation = 'chat/conversations/' + f.conversation.id
  const instructions = '麻烦把这份 Word 的标题改为周五讨论，其余内容不变，发回修订稿。文件名用“会议纪要-周五.docx”。'
  const sent = await f.call(conversation + '/agent-files', {
    filename: '会议纪要.docx', mediaType: agentWordMediaType, contentBase64: original.toString('base64'), text: instructions,
  }, 0, delegationHeaders)
  expect(sent.statusCode, sent.body).toBe(201)
  const { message } = sent.json().data
  const [{ taskId, requestId }] = (await f.call('me/workbench-jobs?edit=files-v1')).json().data
  expect((await f.call('me/workbench-jobs?edit=html-v1')).json().data).toEqual([])
  expect((await f.call('me/workbench-jobs?edit=files-v1', undefined, 1)).json().data).toEqual([])
  f.target.taskId = taskId
  f.set({ route: '#/chat', workbenchEnabled: false })
  await expect.poll(() => f.relay.workbenchReady()).toBe(true)
  await f.poll()
  expect(f.prompts).toHaveLength(0)
  expect(f.db.prepare("SELECT json_type(document,'$.workspaceSetup.lease') lease FROM personal_work_tasks WHERE id=?").get(taskId)?.lease).toBeNull()
  const waiting = (await f.call('work/tasks/' + taskId, undefined, 0, delegationHeaders)).json().data
  expect(waiting).toMatchObject({workbenchJob:{status:'pending_device'},result:null})
  f.set({ workbenchEnabled: true })
  await Promise.all([f.poll(), f.poll()])
  expect(f.prompts, JSON.stringify(f.businessCalls.map(({ url, status }) => ({ url, status })))).toHaveLength(1)
  expect(f.selected).toEqual([])
  const modelInput = f.prompts[0].content[0].text
  expect(modelInput.split(instructions)).toHaveLength(2)
  expect(modelInput).toContain('acceptcat_workbench_sources')
  expect(modelInput).toContain('验收要求')
  const { sessionId } = f.prompts[0]
  const agent = { session: { id: sessionId } }, signal = new AbortController().signal
  await f.preStep(sessionId)
  const { files } = JSON.parse(await f.tools.get('acceptcat_workbench_sources').execute({}, { agent }))
  expect(files).toHaveLength(1)
  expect(files[0].filename).toBe('会议纪要.docx')
  expect(files[0].text.trimEnd()).toBe('周一讨论\n请携带材料。')
  await f.tools.get('acceptcat_workbench_write').execute({
    title: '周五讨论', sections: [{ title: '正文', body: '请携带材料。' }],
  }, { agent, signal })
  const taskPath = 'work/tasks/' + taskId
  expect((await f.call(taskPath, undefined, 0, delegationHeaders)).json().data.result).toBeNull()
  f.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user-rpc', rpcId: requestId } } },
    { type: 'tool/call', seq: 3, data: { name: 'acceptcat_workbench_write', callId: 'write-word' } },
    { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'write-word', isError: false } } },
    { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '仅在工作台看到这条执行说明。' }] } } },
    { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } })
  f.set({ running: false, workbenchEnabled: false })
  await expect.poll(async () => (await f.call('work-execution/personal/' + taskId)).json().data.execution.phase,
    { interval: 250, timeout: 7500 }).toBe('finished')
  await f.poll()
  await f.poll()
  const completed = (await f.call(taskPath, undefined, 0, delegationHeaders)).json().data
  expect(completed).toMatchObject({ status: 'awaiting_review', result: { accepted: false } })
  expect(completed.result.sources).toHaveLength(1)
  const [{ label, locator }] = completed.result.sources
  expect(label).toBe('会议纪要-周五.docx')
  const [, fileId] = locator.split(':')
  const downloaded = await f.call('research-library/files/' + fileId + '/content?version=1')
  expect(downloaded.statusCode, downloaded.body).toBe(200)
  expect(downloaded.rawPayload).toEqual(revised)
  expect(new AdmZip(downloaded.rawPayload).readAsText('word/document.xml')).toContain('周五讨论')
  expect((await f.call('research-library/files/' + fileId + '/content?version=1', undefined, 1)).statusCode).toBe(404)
  const receiptPath = conversation + '/messages/' + completed.result.messageId
  const receipt = (await f.call(receiptPath + '/details')).json().data
  expect(receipt).toMatchObject({ replyTo: { messageId: message.id }, message: { text: '「' + label + '」已交回，可以下载查看。' } })
  expect((await f.call(receiptPath + '/project-notice?workbench=result-v2', undefined, 0, delegationHeaders)).json().data)
    .toMatchObject({ taskId, kind: 'workbench_result', receipt: { sources: [{ label, locator }], summary: receipt.message.text } })
  expect(f.businessCalls.filter(call => call.url.endsWith('/work/tasks/' + taskId + '/result'))).toHaveLength(1)
  f.set({ route: '#/dsh?task=' + taskId + '&taskKind=personal' })
  const { binding } = await f.ipc('task-dsh-open', false)
  expect(binding.sessionId).toBe(sessionId)
  expect(f.selected).toEqual([sessionId])
  expect(f.prompts).toHaveLength(1)
  expect(await readFile(path.join(binding.directory, binding.sources[0].localName))).toEqual(original)

  f.events.length = 0
  f.set({ route: '#/chat' })
  const followup = await f.call(conversation + '/agent-messages', {
    text: '再把第二段改短一点，继续用你刚才那版。',
  }, 0, delegationHeaders)
  expect(followup.statusCode, followup.body).toBe(201)
  const nextTaskId = followup.json().data.turn.assistantReceipt?.taskId
  expect(nextTaskId).toBeTruthy()
  expect(nextTaskId).not.toBe(taskId)
  const nextTask = (await f.call('work/tasks/' + nextTaskId, undefined, 0, delegationHeaders)).json().data
  expect(nextTask.workbenchJob).toMatchObject({ format: 'docx', sourceFiles: [{ id: fileId, version: 1 }] })
  f.set({ workbenchEnabled: true })
  await f.poll()
  expect(f.prompts).toHaveLength(2)
  const nextSession = f.prompts[1].sessionId
  expect(nextSession).not.toBe(sessionId)
  await f.preStep(nextSession)
  const nextSource = JSON.parse(await f.tools.get('acceptcat_workbench_sources').execute({}, { agent: { session: { id: nextSession } } }))
  expect(nextSource.files).toHaveLength(1)
  expect(nextSource.files[0]).toMatchObject({ filename: label, excerpts: [{ pageNumber: 1, text: expect.stringContaining('周五讨论') }] })
  expect(nextSource.files[0].excerpts[0].text).not.toContain('周一讨论')
})

it.each([
  {
    name: 'heading text from an older execution reply',
    instructions: '把这个网页的标题改成“阶段成果”，其他地方别动。',
    original: '\ufeff<!doctype html>\r\n<title>研究项目</title>\r\n<h1>项目进度</h1>\r\n<p>原有说明</p>\r\n',
    oldText: '<h1>项目进度</h1>', newText: '<h1>阶段成果</h1>',
    reply: 'raw model trace should stay in the workbench', historical: true,
    summary: '页面主标题已改成「阶段成果」。',
  },
  {
    name: 'heading color from the verified stylesheet and same-turn report',
    instructions: '把冬季读书会的标题改成紫色。',
    original: '<!doctype html><style>.event-title { color: black }</style><h1 class="event-title">冬季读书会</h1>',
    oldText: 'color: black', newText: 'color: #7c3aed',
    reply: '冬季读书会的标题已经改成紫色了。',
    summary: '冬季读书会的标题已经改成紫色了。',
  },
  {
    name: 'verified text from a partially completed commission',
    instructions: '把正文改成“周五晚七点”，再加上报名表。',
    original: '<!doctype html><h1>冬季读书会</h1><p>待定时间</p>',
    oldText: '<p>待定时间</p>', newText: '<p>周五晚七点</p>',
    reply: '正文已改成周五晚七点。报名表还没加。\n交付状态：部分完成',
    summary: '正文已改成「周五晚七点」。还有部分改动没完成。',
  },
])('a private HTML commission returns $name', async ({ instructions, original, oldText, newText, reply, summary, historical }) => {
  const f = await fixture()
  const revised = original.replace(oldText, newText)
  const sent = await f.call(`chat/conversations/${f.conversation.id}/agent-files`, {
    filename: '组会网页.html', mediaType: 'text/html', contentBase64: Buffer.from(original).toString('base64'), text: instructions,
  }, 0, editHeaders)
  expect(sent.statusCode, sent.body).toBe(201)
  const { message } = sent.json().data
  const pending = await f.call('me/workbench-jobs?edit=html-v1')
  expect(pending.statusCode, pending.body).toBe(200)
  expect(pending.json().data).toHaveLength(1)
  const [{ taskId, requestId }] = pending.json().data
  const taskPath = `work/tasks/${taskId}`
  expect((await f.call('me/workbench-jobs')).json().data).toEqual([])
  expect((await f.call('me/workbench-jobs?edit=html-v1', undefined, 1)).json().data).toEqual([])
  expect((await f.call(taskPath, undefined, 0, { 'x-acceptcat-workbench-jobs': 'jobs-v1', 'x-acceptcat-task-files': 'files-v1' })).json().data)
    .not.toHaveProperty('workbenchJob')

  f.target.taskId = taskId
  const taskRoute = `#/dsh?task=${taskId}&taskKind=personal`
  f.set({ route: taskRoute })
  expect(await f.ipc('task-dsh-open', false)).toBeUndefined()
  expect(f.rpcCalls).toEqual([])
  expect(f.selected).toEqual([])

  f.set({ route: '#/chat' })
  await expect.poll(() => f.relay.workbenchReady()).toBe(true)
  await Promise.all([f.poll(), f.poll()])
  expect(f.prompts).toHaveLength(1)
  const modelInput = f.prompts[0].content[0].text
  const policy = (await f.call(`work-context/personal/${taskId}`)).json().data
  expect(modelInput.split(instructions)).toHaveLength(2)
  expect(modelInput).toContain(policy.platform.content)
  expect(modelInput).toContain('acceptcat_workbench_sources')
  expect(modelInput).toContain('acceptcat_workbench_edit')
  expect(modelInput).toContain('不覆盖已有文件')
  expect(modelInput).toContain('保存一份修订后的 HTML 文件')
  expect(modelInput).toContain('交付状态：部分完成')
  expect(modelInput).toContain('交付状态：需要核对')
  expect(modelInput).not.toContain('"kind":"task"')
  expect(modelInput).not.toContain(taskId)
  expect(f.selected).toEqual([])
  const { sessionId } = f.prompts[0]
  expect(sessionId).toMatch(/^acceptcat-job-html-/)
  const schemas = ['acceptcat_workbench_sources', 'acceptcat_workbench_edit', 'acceptcat_workbench_write', 'subagent']
  expect(await f.assembleTools(sessionId, schemas)).toEqual(schemas.slice(0, 2))
  expect(await f.assembleTools('acceptcat-job-artifact', schemas)).toEqual([schemas[0], schemas[2]])
  expect(await f.assembleTools('acceptcat-unmanaged', schemas)).toEqual(schemas)
  await f.preStep(sessionId)
  const agent = { session: { id: sessionId } }, signal = new AbortController().signal
  const sources = f.tools.get('acceptcat_workbench_sources'), editor = f.tools.get('acceptcat_workbench_edit')
  expect(f.toolGuard({ agent, name: 'shell' })).toBeTruthy()
  expect(f.toolGuard({ agent, name: 'acceptcat_workbench_write' })).toBeTruthy()
  expect(f.toolGuard({ agent, name: 'acceptcat_workbench_edit' })).toBeUndefined()
  const input = JSON.parse(await sources.execute({}, { agent }))
  expect(input.files).toEqual([{ filename: '组会网页.html', html: original }])
  await expect(editor.execute({ replacements: [{ oldText: '不存在的片段', newText: '跳过' }] }, { agent, signal })).rejects.toThrow()
  await editor.execute({ replacements: [{ oldText, newText }] }, { agent, signal })
  await expect(editor.execute({ replacements: [{ oldText, newText: '错误版本' }] }, { agent, signal })).rejects.toThrow()
  expect((await f.call(taskPath, undefined, 0, editHeaders)).json().data.result).toBeNull()

  f.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user-rpc', rpcId: requestId } } })
  if (!historical) f.events.push(
    { type: 'tool/call', seq: 3, data: { name: 'acceptcat_workbench_edit', callId: 'edit-call' } },
    { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'edit-call', isError: false } } },
  )
  f.events.push(
    { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: reply }] } } },
    { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } })
  f.set({ running: false })
  await expect.poll(async () => (await f.call(`work-execution/personal/${taskId}`)).json().data.execution.phase,
    { interval: 250, timeout: 7_500 }).toBe('finished')
  await f.poll(); await f.poll()
  expect(f.prompts).toHaveLength(1)
  const result = (await f.call(taskPath, undefined, 0, editHeaders)).json().data
  expect(result.status).toBe('awaiting_review')
  expect(result.result.summary).toBe(summary)
  const resultPath = `chat/conversations/${f.conversation.id}/messages/${result.result.messageId}`
  const resultMessage = await f.call(`${resultPath}/details`)
  expect(resultMessage.json().data).toMatchObject({ message: { origin: 'service', text: result.result.summary }, replyTo: { messageId: message.id } })
  expect(resultMessage.body).not.toContain('raw model trace')
  expect((await f.call(`${resultPath}/project-notice?workbench=result-v2`)).json().data).toMatchObject({
    taskId, kind: 'workbench_result', receipt: { sources: result.result.sources, summary: result.result.summary },
  })
  const [{ locator, label }] = result.result.sources
  expect(label).toBe('修订稿-组会网页.html')
  const [, fileId] = locator.split(':')
  const content = await f.call(`research-library/files/${fileId}/content?version=1`)
  expect(content.statusCode).toBe(200)
  expect(content.rawPayload).toEqual(Buffer.from(revised))
  expect((await f.call(`research-library/files/${fileId}/content?version=1`, undefined, 1)).statusCode).toBe(404)
  const submissions = f.businessCalls.filter(call => call.url.endsWith(`/work/tasks/${taskId}/result`))
  expect(submissions).toHaveLength(1)
  expect(submissions[0].body.text).toBe(historical ? '网页修订稿已交回，可以打开查看。' : reply)
  const day = nativeRuntime.localDelegationDate(result.createdAt)
  const record = await readFile(path.join(f.root, 'task-workspaces', f.account.identity, 'assistant-days', day, '当日记录.md'), 'utf8')
  expect(record).toContain(instructions)
  expect(record).toContain(result.result.summary)
  expect(record).toContain('修订稿\\-组会网页\\.html')
  expect(record).toContain('执行会话的回复：' + reply.split('\n')[0])

  f.set({ route: taskRoute })
  const rpcCount = f.rpcCalls.length
  const { binding } = await f.ipc('task-dsh-open', false)
  expect(binding.sessionId).toBe(sessionId)
  expect(f.selected).toEqual([sessionId])
  expect(f.rpcCalls.slice(rpcCount)).not.toContain('session/create')
  expect(f.prompts).toHaveLength(1)
  f.sessions.delete(sessionId)
  await expect(f.ipc('task-dsh-open', false)).rejects.toThrow('DSH 会话需要恢复或迁移')
  expect(f.selected).toEqual([sessionId])
  expect(f.rpcCalls.slice(rpcCount)).not.toContain('session/create')
  expect(f.prompts).toHaveLength(1)

  f.sessions.set(sessionId, binding.directory)
  expect(await f.htmlSource(sessionId, 2, false)).toEqual({ filename: '组会网页.html', primary: 'preview' })
  expect(await f.htmlSource(sessionId, 2, true)).toEqual({ filename: '组会网页.html', html: original })
  expect(await f.htmlSource(sessionId, 3, true)).toBeUndefined()
  expect(await f.htmlSource('acceptcat-job-html-another-task', 2, true)).toBeUndefined()
  f.set({ actor: 1 })
  await expect(f.htmlSource(sessionId, 2, true)).rejects.toMatchObject({ status: 404 })
  f.set({ actor: 0 })
  const localSource = path.join(binding.directory, binding.sources[0].localName)
  writeFileSync(localSource, original.replace('<h1', '<h2'))
  await expect(f.htmlSource(sessionId, 2, true)).rejects.toThrow('未通过版本校验')
  writeFileSync(localSource, original)

  const accepted = await f.call(taskPath + '/review', { decision: 'accept', expectedVersion: result.version, messageId: result.result.messageId }, 0, editHeaders)
  expect(accepted.statusCode, accepted.body).toBe(200)
  expect(await f.htmlSource(sessionId, 2, true)).toEqual({ filename: '组会网页.html', html: original })
  const withdrawal = await f.call(`chat/conversations/${f.conversation.id}/messages/${message.id}/withdraw`, { expectedVersion: 1 })
  expect(withdrawal.statusCode, withdrawal.body).toBe(200)
  await expect(f.htmlSource(sessionId, 2, true)).rejects.toMatchObject({ status: 403 })
})

it('an interrupted automatic edit reports once and retries the same task without overwriting the earlier file', async () => {
  const f = await fixture()
  const sent = await f.call(`chat/conversations/${f.conversation.id}/agent-files`, {
    filename: '进度.html', mediaType: 'text/html', contentBase64: Buffer.from('<h1>项目进度</h1>').toString('base64'),
    text: '把这个网页的标题改成“阶段成果”，其他地方别动。',
  }, 0, editHeaders)
  expect(sent.statusCode, sent.body).toBe(201)
  const [{ taskId, requestId }] = (await f.call('me/workbench-jobs?edit=html-v1')).json().data
  const executionPath = `work-execution/personal/${taskId}`
  f.set({ route: '#/chat' })
  await expect.poll(() => f.relay.workbenchReady()).toBe(true)
  await f.poll()
  expect(f.prompts).toHaveLength(1)
  const firstSession = f.prompts[0].sessionId
  const directory = f.sessions.get(firstSession)!
  const editor = f.tools.get('acceptcat_workbench_edit')
  const signal = new AbortController().signal
  await editor.execute({ replacements: [{ oldText: '项目进度', newText: '阶段成果' }] }, { agent: { session: { id: firstSession } }, signal })
  const previousOutput = path.join(directory, '修订稿-进度.html')
  expect(await readFile(previousOutput, 'utf8')).toBe('<h1>阶段成果</h1>')
  const { execution } = (await f.call(executionPath)).json().data
  const failure = { phase: 'failed', requestId, executionId: execution.id, deviceId: execution.deviceId }
  expect((await f.call(`${executionPath}/report`, failure, 1)).statusCode).toBe(404)
  expect((await f.call(`${executionPath}/report`, failure)).statusCode).toBe(200)
  expect((await f.call(`${executionPath}/report`, failure)).statusCode).toBe(200)
  await f.poll()
  const work = (await f.call(`work/tasks/${taskId}`, undefined, 0, editHeaders)).json().data
  expect(work).toMatchObject({ status: 'blocked', workbenchJob: { failure: 'execution_failed' }, result: null })
  const stored = f.db.prepare("SELECT json_extract(document,'$.workspaceSetup.automaticEdit.failureMessageId') failureId FROM personal_work_tasks WHERE id=?").get(taskId)!
  const failurePath = `chat/conversations/${f.conversation.id}/messages/${stored.failureId}`
  const detail = (await f.call(`${failurePath}/details`)).json().data
  expect(detail).toMatchObject({ message: { text: '这次处理没有完成，还没有交付文件。回复「重试」可以在原任务再试。' },
    replyTo: { messageId: sent.json().data.message.id } })
  expect((await f.call(`${failurePath}/project-notice?workbench=result-v2`)).json().data).toEqual({ taskId, kind: 'workbench_failure' })
  expect(f.db.prepare("SELECT COUNT(*) count FROM chat_messages WHERE conversation_id=? AND json_extract(document,'$.text')=?")
    .get(f.conversation.id, detail.message.text)?.count).toBe(1)
  expect(f.businessCalls.filter(call => call.url.endsWith(`/work/tasks/${taskId}/result`))).toHaveLength(0)

  f.set({ running: false })
  const retry = await f.call(`chat/conversations/${f.conversation.id}/agent-messages`, {
    text: '重试。', replyToMessageId: stored.failureId,
  }, 0, editHeaders)
  expect(retry.statusCode, retry.body).toBe(201)
  expect(retry.json().data.turn.assistantReceipt.taskId).toBe(taskId)
  const [{ requestId: newRequestId }] = (await f.call('me/workbench-jobs?edit=html-v1')).json().data
  expect(newRequestId).not.toBe(requestId)
  await expect.poll(async () => { await f.poll(); return f.prompts.length }, { interval: 125, timeout: 7500 }).toBe(2)
  const secondSession = f.prompts[1].sessionId
  await editor.execute({ replacements: [{ oldText: '项目进度', newText: '阶段成果' }] }, { agent: { session: { id: secondSession } }, signal })
  expect(await readFile(previousOutput, 'utf8')).toBe('<h1>阶段成果</h1>')
  expect(await readFile(path.join(directory, `output-${newRequestId}`, '修订稿-进度.html'), 'utf8')).toBe('<h1>阶段成果</h1>')
  f.events.push({ type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user-rpc', rpcId: newRequestId } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  f.set({ running: false })
  await expect.poll(async () => (await f.call(executionPath)).json().data.execution.phase, { interval: 250, timeout: 7_500 }).toBe('finished')
  await f.poll()
  const result = (await f.call(`work/tasks/${taskId}`, undefined, 0, editHeaders)).json().data
  expect(result.result.sources).toMatchObject([{ label: '修订稿-进度.html' }])
})

it('automatic native attachment reaches the real pre-step hook with verified discussion, material path and applicable private habit', async () => {
  const f = await fixture(), opened = await f.ipc('task-dsh-open', true)
  f.set({ picker: [f.material] }); await f.ipc('task-dsh-add-local')
  const attached = await f.ipc('task-dsh-attach-context', { messages: [{ conversationId: f.conversation.id, messageId: f.message.id, text: 'SPOOFED RENDERER TEXT' }] })
  const text = await f.preStep(opened.binding.sessionId)
  expect(text).toContain('SERVER VERIFIED TASK DISCUSSION'); expect(text).not.toContain('SPOOFED RENDERER TEXT')
  expect(text).toContain('PRIVATE APPLICABLE HABIT'); expect(text).not.toContain('UNRELATED PRIVATE HABIT')
  expect(text).toContain('PRIVATE SCOPED METHOD NOTE')
  const material = attached.binding.localMaterials.find((item: any) => item.filename === 'selected-material.txt')
  expect(material.sha256).toBe(createHash('sha256').update('VERIFIED MATERIAL CONTENT').digest('hex'))
  const entries = JSON.parse(text.split('\n')[1]!)
  const materialContext = JSON.parse(entries.find((entry: any) => entry.title === 'selected-material.txt').content)
  expect(materialContext.path).toBe(await realpath(path.join(f.work, material.localName)))
  expect(await readFile(path.join(f.work, material.localName), 'utf8')).toBe('VERIFIED MATERIAL CONTENT')
  expect(attached.binding.contextAttachment.path).toBe('session:' + opened.binding.sessionId)
  expect(f.selected).toEqual([opened.binding.sessionId]); expect(f.rpcCalls).not.toContain('session/prompt')
  expect(await readdir(f.work)).toEqual([material.localName])
  expect(await readFile(path.join(f.root, 'task-workspaces', f.account.identity, 'personal-' + f.target.taskId + '.json'), 'utf8')).not.toContain('PRIVATE APPLICABLE HABIT')
  expect(await f.preStep('acceptcat-unrelated')).toBe('')
})

it('native DSH corrections pass authenticated feedback and preserve separate habits while revising the same topic', async () => {
  const f = await fixture(), opened = await f.ipc('task-dsh-open', true)
  await f.ipc('task-dsh-attach-context')
  const first = await f.feedback(opened.binding.sessionId, '以后汇报先给结论')
  expect(first).toContain('以后汇报先给结论')
  const initial = (await f.call('me/memories?status=all&limit=100')).json().data.find((item: any) => item.topic === '工作台 · 汇报')
  expect(initial.version).toBe(1)
  const next = await f.feedback(opened.binding.sessionId, '以后汇报先列证据')
  expect(next).toContain('以后汇报先列证据'); expect(next).not.toContain('以后汇报先给结论')
  await f.feedback(opened.binding.sessionId, '以后比较论文时按实验设置逐项对照')
  const memories = (await f.call('me/memories?status=all&limit=100')).json().data
  const corrected = memories.find((item: any) => item.topic === initial.topic)
  expect(corrected.id).toBe(initial.id); expect(corrected.version).toBe(2)
  expect(memories.some((item: any) => item.topic === '工作台 · 比较论文' && item.content === '以后比较论文时按实验设置逐项对照')).toBe(true)
  const writes = f.businessCalls.filter(item => item.url === '/api/v1/me/memories' && item.method === 'POST')
  expect(writes).toHaveLength(3); expect(writes.every(item => item.headers['x-csrf-token'] === f.account.csrf && /^[a-f0-9]{64}$/.test(item.headers['idempotency-key']))).toBe(true)
  expect((await f.call('me/memories?status=all&limit=100', undefined, 1)).json().data).toEqual([])
  const count = writes.length
  await f.feedback(opened.binding.sessionId, '以后汇报先用表格', 'tool')
  await f.feedback(opened.binding.sessionId, '这次先列结果')
  expect(f.businessCalls.filter(item => item.url === '/api/v1/me/memories' && item.method === 'POST')).toHaveLength(count)
  const original = f.events[0]
  await expect(f.hooks.taskFeedback({ sessionId: opened.binding.sessionId, seq: original.seq, messageId: original.data.id, text: '以后汇报先伪造改写' })).rejects.toThrow(/原始会话不一致/)
})

it('running native sessions reauthorize background metadata without rotating or prompting their native session', async () => {
  const f = await fixture(), opened = await f.ipc('task-dsh-open', true)
  await f.ipc('task-dsh-attach-context')
  f.set({ running: true })
  expect(await f.preStep(opened.binding.sessionId)).toContain('PRIVATE APPLICABLE HABIT')
  const attached = await f.ipc('task-dsh-attach-context')
  expect(attached.binding.sessionId).toBe(opened.binding.sessionId)
  expect(attached.binding.contextAttachment.path).toBe('session:' + opened.binding.sessionId)
  expect((await f.ipc('task-dsh-status')).phase).toBe('running')
  expect(f.rpcCalls).not.toContain('session/prompt')
  expect(f.rpcCalls.filter(method => method === 'session/create')).toHaveLength(1)
  f.set({ running: false }); expect((await f.ipc('task-dsh-attach-context')).binding.sessionId).toBe(opened.binding.sessionId)
})

it('a task becoming shared drops private habits and rejects preference writes; revoked login clears the native prompt', async () => {
  const f = await fixture(), opened = await f.ipc('task-dsh-open', true)
  await f.ipc('task-dsh-attach-context')
  expect(await f.preStep(opened.binding.sessionId)).toContain('PRIVATE APPLICABLE HABIT')
  const peer = f.db.prepare("SELECT id FROM chat_contacts WHERE kind='human' AND owner_id='member_B'").get()!
  f.db.prepare("INSERT INTO personal_work_participants(task_id,contact_id,status) VALUES(?,?,'invited')").run(f.target.taskId, peer.id!)
  const text = await f.preStep(opened.binding.sessionId)
  expect(text).not.toContain('PRIVATE APPLICABLE HABIT'); expect(text).not.toContain('UNRELATED PRIVATE HABIT')
  expect(text).not.toContain('PRIVATE SCOPED METHOD NOTE')
  await f.feedback(opened.binding.sessionId, '以后汇报先用证据表')
  expect(f.businessCalls.filter(item => item.url === '/api/v1/me/memories' && item.method === 'POST')).toEqual([])
  f.set({ valid: false })
  await expect(f.preStep(opened.binding.sessionId)).rejects.toThrow(/任务背景当前不可核验/)
  expect(f.registrations[0].text({ scope: { session: { id: opened.binding.sessionId } } })).toBe('')
})

it('uses legacy task context on a host with the same contract version without the scoped-memory capability', async () => {
  const f = await fixture(false), opened = await f.ipc('task-dsh-open', true)
  await f.ipc('task-dsh-attach-context')
  const text = await f.preStep(opened.binding.sessionId)
  expect(text).toContain('PRIVATE APPLICABLE HABIT')
  expect(text).not.toContain('PRIVATE SCOPED METHOD NOTE')
  expect(f.businessCalls.some(item => item.url.endsWith('/scoped-memory'))).toBe(false)
})

it('blocks reopening a native session and reading its cached original after source withdrawal',async()=>{
  const f=await fixture(false)
  await f.ipc('task-dsh-open',true)
  const collection=await f.call('research-library/collections',{name:'合成工作资料',scope:'task_scoped',taskIds:[f.target.taskId]})
  expect(collection.statusCode,collection.body).toBe(201)
  const {id,version}=collection.json().data
  const imported=await f.call(`research-library/collections/${id}/files`,{expectedCollectionVersion:version,
    filename:'synthetic.txt',mediaType:'text/plain',contentBase64:Buffer.from('REVOKABLE_NATIVE_TEXT').toString('base64')})
  expect(imported.statusCode,imported.body).toBe(201)
  const file=imported.json().data
  await f.ipc('task-dsh-import',{kind:'library',id:file.id,version:file.version})
  const current=await f.ipc('task-dsh-status')
  const cached=current.binding.sources.find((item:any)=>item.id===file.id).localName
  expect((await f.ipc('task-dsh-output',cached)).preview).toBe('REVOKABLE_NATIVE_TEXT')
  f.set({route:`#/workbench?task=${f.target.taskId}&taskKind=personal`})
  const revoked=await f.call(`research-library/files/${file.id}/withdraw`,{expectedVersion:file.version})
  expect(revoked.statusCode,revoked.body).toBe(200)
  await expect(f.ipc('task-dsh-open',false)).rejects.toThrow()
  await expect(f.ipc('task-dsh-output',cached)).rejects.toThrow()
})
