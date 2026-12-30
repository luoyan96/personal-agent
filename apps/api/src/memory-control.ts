import { memoryControlRoutes, type RequestFor } from '@research-agent-platform/contracts'
import { hash } from './auth.js'
import { agentOwner, correctTopic, readTopicSources } from './assistant-topics.js'
import { changeLongMemory, listLongMemory, proposeLongMemory, readLongMemory } from './assistant-long-memory.js'
import type { ChatService } from './chat.js'
import { fail } from './errors.js'

type Command = keyof typeof memoryControlRoutes
export function isMemoryControlCommand(name: string): name is Command {
  return Object.hasOwn(memoryControlRoutes, name)
}

export function runMemoryControl(s: ChatService, name: Command, request: RequestFor<Command>) {
  if (name === 'assistantTopicSources') {
    const { params } = request as RequestFor<typeof name>
    return { data: readTopicSources(s, params.id) }
  }
  if (name === 'listAssistantLongMemory') {
    const { query } = request as RequestFor<typeof name>
    return { data: listLongMemory(s, query.assistantId, query.search, query.offset) }
  }
  const { id } = request.params as { id?: string }
  const resource = id ?? (request.body as RequestFor<'proposeAssistantLongMemory'>['body']).assistantId
  if (name === 'correctAssistantTopic') {
    const topic = s.db.prepare('SELECT assistant_id FROM assistant_topics WHERE id=? AND owner_id=?').get(resource, s.c.actor.id)
    if (!topic) fail('NOT_FOUND')
    agentOwner(s, String(topic.assistant_id))
  }
  const key = (request.headers as { 'Idempotency-Key': string })['Idempotency-Key']
  const fingerprint = hash(JSON.stringify(request.body))
  const receipt = s.db.prepare('SELECT request_hash,response_json FROM idempotency_results WHERE actor_id=? AND command=? AND resource_id=? AND key=?')
    .get(s.c.actor.id, name, resource, key)
  if (receipt) {
    if (receipt.request_hash !== fingerprint) fail('IDEMPOTENCY_CONFLICT')
    const saved = JSON.parse(String(receipt.response_json)) as { id: string; version: number; deleted?: boolean }
    return { data: name === 'correctAssistantTopic' ? saved : readLongMemory(s, saved.id) }
  }
  const data = name === 'correctAssistantTopic' ? correctTopic(s, resource, (request as RequestFor<typeof name>).body)
    : name === 'proposeAssistantLongMemory' ? proposeLongMemory(s, (request as RequestFor<typeof name>).body)
    : changeLongMemory(s, resource, (request as RequestFor<typeof name>).body)
  const saved = name === 'correctAssistantTopic' ? data : { id: data.id, version: data.version }
  s.db.prepare('INSERT INTO idempotency_results VALUES(?,?,?,?,?,?,?,?)')
    .run(s.c.actor.id, name, resource, key, fingerprint, JSON.stringify(saved), 200, new Date(s.clock()).toISOString())
  return { data }
}
