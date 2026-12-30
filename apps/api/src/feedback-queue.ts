import type { DatabaseSync } from 'node:sqlite'
import type { ChatService } from './chat.js'
import { preferenceSourceCurrent, preferenceTopicKey, readPersonalPreferences } from './personal-preferences.js'
import { assistantProactiveSettings } from './assistant-greetings.js'
import { groupAudience, groupDerivedMessageCurrent, groupSourceMessagesCurrent } from './group-sharing-sources.js'

export const preferenceTopic = '交流与工作习惯'

export function enqueueFeedback(db: DatabaseSync, member: string, lab: string, scope: string, kind: 'chat'|'planning'|'review', source: string) {
  const settings = scope ? undefined : assistantProactiveSettings(db, member)
  if (settings && !settings.learnFromChat) return
  db.prepare('INSERT INTO assistant_feedback(member_id,lab_id,scope,kind,source_id,learning_version) VALUES(?,?,?,?,?,?) ON CONFLICT(kind,source_id) DO NOTHING')
    .run(member, lab, scope, kind, source, settings?.version ?? null)
}

export function currentHabit(db: DatabaseSync, member: string, scope = '', service?: ChatService) {
  if (scope) {
    const row = db.prepare(`SELECT p.content,s.source_ids FROM group_dialogue_preferences p LEFT JOIN group_dialogue_preference_sources s
      ON s.member_id=p.member_id AND s.conversation_id=p.conversation_id WHERE p.member_id=? AND p.conversation_id=?`).get(member, scope)
    const sourceIds=row?.source_ids?JSON.parse(String(row.source_ids)) as string[]:[]
    const audience=groupAudience(db,scope)
    const current=sourceIds.length>0&&groupSourceMessagesCurrent(db,scope,sourceIds,audience.messageFloor,audience.joinedAtMs)&&
      sourceIds.every(id=>groupDerivedMessageCurrent(db,id,member,true))
    return { content: current?String(row?.content??''):'', sourceIds:current?sourceIds:[], revoked: false, version: 0, id: null, writable: true }
  }
  const selected = readPersonalPreferences(db, member).effective.find(value => preferenceTopicKey(value.topic) === preferenceTopicKey(preferenceTopic))
  // Before explicit write provenance existed, manual edits and reflected
  // summaries could share origin=feedback. Preserve every ambiguous old value.
  const automatic = selected?.topic === preferenceTopic && selected.origin === 'feedback' && selected.automaticHabit
  const available = selected?.status === 'confirmed' && (!service || preferenceSourceCurrent(service, selected))
  return { content: available ? selected.content : '', sourceIds:[] as string[], revoked: selected?.status === 'revoked',
    version: selected?.version ?? 0, id: selected?.id ?? null, writable: !selected || (available && automatic) }
}
