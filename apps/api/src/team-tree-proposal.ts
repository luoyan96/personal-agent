import type { ChatService } from './chat.js'
import { teamDraftSource } from './assistant-chain-steps.js'
import { assistantLabDirectory } from './assistant-lab-directory.js'
import { isMessageRetracted } from './chat-message-actions.js'
import { contextTerms, relatedScore } from './dialogue-context.js'
import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { TeamTreePlan, TeamTreePreview, routes, type RequestFor } from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { hash, signingKey } from './auth.js'
import { fail } from './errors.js'

export const teamTreeSystem = PERSONAL_ASSISTANT_PROMPTS.tree

const inventoryContextBytes = 3600
const confirmationCommand = 'confirmTeamTaskTree'

function inventory(c: Collaboration, labId: string) {
  const rows = c.teamTaskTree.visibleTitles(labId)
  const labName = String(c.db.prepare('SELECT name FROM labs WHERE id=?').get(labId)!.name)
  const fingerprint = hash(JSON.stringify({ labId, labName, rows }))
  return { rows, labName, fingerprint }
}

export function teamTreeContext(c: Collaboration, labId: string, requestText = '') {
  const { rows, labName, fingerprint } = inventory(c, labId)
  const hierarchy: TeamTreePlan['nodes'] = []
  const indices = new Map<string, number>()
  const children = new Map<string | null, typeof rows>()
  for (const row of rows) {
    const siblings = children.get(row.parentId) ?? []
    siblings.push(row)
    children.set(row.parentId, siblings)
  }
  // Prefer explicitly named nodes and their complete ancestor paths before the remaining tree.
  const byId = new Map(rows.map(row => [row.id, row]))
  const selected = new Set<string>()
  const queue: typeof rows = []
  for (const row of rows) {
    if (!requestText.includes(row.title)) continue
    const path: typeof rows = []
    let current: typeof row | undefined = row
    while (current && !selected.has(current.id)) {
      path.unshift(current)
      current = current.parentId === null ? undefined : byId.get(current.parentId)
    }
    for (const entry of path) { selected.add(entry.id); queue.push(entry) }
  }
  const projects=rows.filter(row=>row.kind==='project'&&selected.has(row.id))
  queue.push(...children.get(null) ?? [])
  for (let i = 0; i < queue.length; i++) {
    const row = queue[i]!
    if (indices.has(row.id)) continue
    if (row.parentId !== null && !indices.has(row.parentId)) continue
    const node = { kind: row.kind, title: row.title, parent: row.parentId === null ? null : indices.get(row.parentId)! }
    if (Buffer.byteLength(JSON.stringify([...hierarchy, node]), 'utf8') > inventoryContextBytes) break
    indices.set(row.id, hierarchy.length)
    hierarchy.push(node)
    queue.push(...children.get(row.id) ?? [])
  }
  return { labId, labName, hierarchy, fingerprint, projectId:projects.length===1?projects[0]!.id:undefined, truncated: hierarchy.length !== rows.length }
}

function previewSignature(c: Collaboration, payload: string, approved: Omit<TeamTreePreview, 'token'>) {
  return createHmac('sha256', signingKey(c.db)).update(JSON.stringify(['team-tree-preview-v1', c.actor.id, payload, approved])).digest('hex')
}

type DraftBinding = { taskId:string; sourceHash:string }
type ChatHandoffBinding = { turnId: string }
type SignedChatHandoff = ChatHandoffBinding & { suggestedDependencies?: number[][] }

export function previewAssistantSteps(s: ChatService, taskId: string) {
  const labId=s.c.labId
  const source=teamDraftSource(s,taskId,labId)
  if (!source) return
  // A coincidentally identical title is not evidence of a shared task.
  const occupied=new Set(s.c.teamTaskTree.visibleTitles(labId).filter(row=>row.parentId===null && row.kind==='project').map(row=>row.title))
  function unique(title:string, names:Set<string>) {
    let candidate=title.trim()
    for(let i=2;names.has(candidate);i++){
      const suffix='（'+i+'）'
      candidate=title.slice(0,200-suffix.length).trim()+suffix
    }
    names.add(candidate)
    return candidate
  }
  const names=new Set<string>()
  const nodes:TeamTreePlan['nodes']=[{kind:'project',title:unique(source.title,occupied),parent:null}]
  for(const step of source.steps)nodes.push({kind:'task',title:unique(step.title,names),parent:0})
  return makeTeamTreePreview(s.c,labId,{nodes},undefined,{taskId,sourceHash:hash(JSON.stringify(source))})
}

export function teamHandoffOptions(s: ChatService, preview: TeamTreePreview) {
  const viewerId = s.c.actor.id
  const directory = assistantLabDirectory(s.db, preview.labId, viewerId)
  if (!directory) fail('NOT_FOUND')
  const candidates = directory.members.flatMap(member => member.id !== viewerId && member.capabilityDescription
    ? [{ memberId: member.id, capability: member.capabilityDescription.normalize('NFKC').toLocaleLowerCase() }] : [])
  return {
    members: directory.members.map(({ id, displayName }) => ({ id, displayName })),
    suggestions: preview.nodes.slice(1).map(({ title }) => candidates
      .map(({ memberId, capability }) => ({ memberId, score: relatedScore(capability, title),
        matchingTerms: contextTerms(title).filter(term => capability.includes(term)).slice(0, 3) }))
      .filter(candidate => candidate.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ memberId, matchingTerms }) => ({ memberId, matchingTerms }))),
  }
}

function isNewProject(nodes: TeamTreePreview['nodes']) {
  const [project, ...tasks] = nodes
  return project?.kind === 'project' && project.parent === null && project.existingId === null && tasks.length >= 1 && tasks.length <= 20 &&
    tasks.every(task => task.kind === 'task' && task.parent === 0 && task.existingId === null)
}

export function makeTeamTreePreview(c: Collaboration, labId: string, plan: TeamTreePlan, expectedFingerprint?: string, draft?: DraftBinding, handoff?: ChatHandoffBinding): TeamTreePreview {
  const valid = TeamTreePlan.safeParse(plan)
  if (!valid.success) fail('VALIDATION_ERROR')
  const { rows, labName, fingerprint } = inventory(c, labId)
  if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) fail('VERSION_CONFLICT')
  const nodes: TeamTreePreview['nodes'] = []
  const siblings = new Set<string>()
  for (const { parent: parentIndex, kind, title } of valid.data.nodes) {
    const key = JSON.stringify([parentIndex, kind, title])
    if (siblings.has(key)) fail('VALIDATION_ERROR')
    siblings.add(key)
    const parent = parentIndex === null ? null : nodes[parentIndex]!.existingId
    // A proposed new parent cannot have existing descendants. Match only exact siblings.
    const matches = parentIndex !== null && parent === null ? [] : rows.filter(row => row.parentId === parent && row.kind === kind && row.title === title)
    if (matches.length > 1) fail('INVALID_STATE')
    nodes.push({ kind, title, parent: parentIndex, existingId: matches[0]?.id ?? null })
  }
  let signedHandoff: SignedChatHandoff | undefined
  if (handoff) {
    if (!isNewProject(nodes)) fail('VALIDATION_ERROR')
    // The root is the only non-step in a handoff. Keep the original wire preview shape.
    const suggestedDependencies = valid.data.nodes.slice(1).map(node => (node.dependsOn ?? []).map(index => index - 1))
    signedHandoff = suggestedDependencies.some(dependencies => dependencies.length) ? { ...handoff, suggestedDependencies } : handoff
  }
  const approved = { labId, labName, nodes }
  const payload = Buffer.from(JSON.stringify({ nonce: randomUUID(), fingerprint, draft, handoff: signedHandoff })).toString('base64url')
  return TeamTreePreview.parse({ ...approved, token: `${payload}.${previewSignature(c, payload, approved)}` })
}

function verifiedFingerprint(c: Collaboration, preview: TeamTreePreview) {
  const { token, ...approved } = preview
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra !== undefined || !/^[a-f0-9]{64}$/.test(signature)) fail('VALIDATION_ERROR')
  const expected = previewSignature(c, payload, approved)
  if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) fail('FORBIDDEN')
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { nonce: string; fingerprint: string; draft?: DraftBinding; handoff?: SignedChatHandoff }
  return data
}

export function teamTreePreviewVisible(c: Collaboration, preview: TeamTreePreview): boolean {
  try {
    verifiedFingerprint(c, preview)
    const { rows } = inventory(c, preview.labId)
    const byId = new Map(rows.map(row => [row.id, row]))
    return preview.nodes.every(node => {
      if (!node.existingId) return true
      const current = byId.get(node.existingId)
      const parent = node.parent === null ? null : preview.nodes[node.parent]?.existingId
      return current?.kind === node.kind && current.title === node.title && current.parentId === parent
    })
  } catch { return false }
}

function assertChatHandoff(s: ChatService, preview: TeamTreePreview, handoff: ChatHandoffBinding) {
  if (!isNewProject(preview.nodes)) fail('VALIDATION_ERROR')
  const turn = s.turn(handoff.turnId)
  if (turn.status !== 'succeeded' || !turn.outputMessageId || isMessageRetracted(s, turn.outputMessageId) || turn.assistantReceipt?.kind !== 'team_tree' ||
      turn.assistantReceipt.preview.token !== preview.token) fail('FORBIDDEN')
  // The finished proposal is committed without another model call.
  const { group } = s.checkTurnInput(turn.id, true, { ignoreModelSelection: true })
  if (group.kind !== 'personal' || group.ownerMemberId !== s.c.actor.id) fail('FORBIDDEN')
}

function appliedTeamTree(c: Collaboration, labId: string, token: string) {
  return c.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(c.actor.id, `${confirmationCommand}:proposal`, labId, hash(token))
}

export function prepareTeamHandoff(s: ChatService, input: RequestFor<'prepareTeamTaskHandoff'>, includeDependencySuggestions = false) {
  const labId = input.params.id
  const { preview } = input.body
  s.c.teamTaskTree.authorizeLab(labId)
  if (preview.labId !== labId) fail('FORBIDDEN')
  const signed = verifiedFingerprint(s.c, preview)
  if (!signed.handoff) fail('VALIDATION_ERROR')
  const applied = appliedTeamTree(s.c, labId, preview.token)
  if (applied) {
    const { data: { created, reused, taskIds } } = routes.confirmTeamTaskTree.response.parse(JSON.parse(String(applied.response_json)))
    if (!taskIds) return routes.prepareTeamTaskHandoff.response.parse({ data: { receipt: { kind: 'draft', created, reused } } })
    const visible = s.c.visible('lab')
    const permitted = s.db.prepare(`SELECT t.id ${visible.sql} AND t.id=?`)
    const tasks = taskIds.flatMap((id, stepIndex) => permitted.get(...visible.values, id) ? [{ id, stepIndex }] : [])
    return routes.prepareTeamTaskHandoff.response.parse({ data: { receipt: { kind: 'tasks', tasks } } })
  }
  if (inventory(s.c, labId).fingerprint !== signed.fingerprint) fail('VERSION_CONFLICT')
  assertChatHandoff(s, preview, signed.handoff)
  const options = input.body.receiptOnly ? undefined : teamHandoffOptions(s, preview)
  const suggestedDependencies = includeDependencySuggestions ? signed.handoff.suggestedDependencies : undefined
  return routes.prepareTeamTaskHandoff.response.parse({ data: {
    receipt: null, ...(options && { options: { ...options, ...(suggestedDependencies && { suggestedDependencies }) } }),
  } })
}

/** Caller owns the transaction for the tree, optional plan, and source links. */
export function confirmTeamTree(s: ChatService, input: RequestFor<'confirmTeamTaskTree'>) {
  const c=s.c
  const labId = input.params.id
  c.teamTaskTree.authorizeLab(labId)
  const { preview, assignments } = input.body
  if (preview.labId !== labId) fail('FORBIDDEN')
  const signed = verifiedFingerprint(c, preview)
  if (assignments && !signed.draft && !signed.handoff) fail('VALIDATION_ERROR')
  const command = confirmationCommand
  const key = input.headers['Idempotency-Key']!
  const requestHash = hash(JSON.stringify(assignments ? { preview, assignments } : preview))
  const cached = c.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
  const previous = cached.get(c.actor.id, command, labId, key)
  if (previous) {
    if (previous.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
    return routes.confirmTeamTaskTree.response.parse(JSON.parse(String(previous.response_json)))
  }
  // A confirmed preview is exactly-once even with a new transport key.
  const proposalKey = hash(preview.token)
  const applied = appliedTeamTree(c, labId, preview.token)
  const save = c.db.prepare('INSERT INTO idempotency_results VALUES (?,?,?,?,?,?,?,?)')
  const at = new Date().toISOString()
  if (applied) {
    if (applied.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT')
    save.run(c.actor.id, command, labId, key, requestHash, applied.response_json!, 200, at)
    return routes.confirmTeamTaskTree.response.parse(JSON.parse(String(applied.response_json)))
  }
  if (inventory(c, labId).fingerprint !== signed.fingerprint) fail('VERSION_CONFLICT')
  if (!teamTreePreviewVisible(c, preview)) fail('VERSION_CONFLICT')
  if (signed.handoff) assertChatHandoff(s, preview, signed.handoff)
  const source = signed.draft && teamDraftSource(s,signed.draft.taskId,labId)
  if (signed.draft && (!source || hash(JSON.stringify(source))!==signed.draft.sourceHash ||
      source.steps.length+1!==preview.nodes.length || preview.nodes.some(node=>node.existingId!==null))) fail('VERSION_CONFLICT')
  if (assignments && (!isNewProject(preview.nodes) || assignments.length !== preview.nodes.length - 1)) fail('VALIDATION_ERROR')
  const ids: string[] = []
  let created = 0
  for (const node of preview.nodes) {
    if (node.existingId !== null) {
      ids.push(node.existingId)
      continue
    }
    const request = { params: { id: labId }, query: {}, headers: input.headers,
      body: { kind: node.kind, title: node.title, parentId: node.parent === null ? null : ids[node.parent]! } }
    c.teamTaskTree.authorize('createTeamTaskNode', request)
    const { data } = routes.createTeamTaskNode.response.parse(c.teamTaskTree.handlers.createTeamTaskNode(request))
    ids.push(data.id)
    created++
  }
  if (source) {
    const link=c.db.prepare(`INSERT INTO assistant_project_events
      (id,project_id,commitment_id,event_key,kind,message_id,document,created_at)
      VALUES (?,?,?,?,'team_draft',NULL,?,?)`)
    source.steps.forEach((step,i)=>link.run(randomUUID(),source.projectId,step.id,
      'team-draft:'+labId+':'+step.id,JSON.stringify({labId,nodeId:ids[i+1]}),at))
  }
  const taskIds = assignments && c.teamTaskTree.activateProject(labId, preview.nodes[0]!.title,
    preview.nodes.slice(1).map((node, index) => ({ id: ids[index + 1]!, title: node.title })), assignments)
  const response = routes.confirmTeamTaskTree.response.parse({ data: { created, reused: ids.length - created, ...(taskIds && { taskIds }) } })
  save.run(c.actor.id, command, labId, key, requestHash, JSON.stringify(response), 200, at)
  save.run(c.actor.id, `${command}:proposal`, labId, proposalKey, requestHash, JSON.stringify(response), 200, at)
  c.changed()
  return response
}
