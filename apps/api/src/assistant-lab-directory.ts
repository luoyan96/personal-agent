import type { DatabaseSync } from 'node:sqlite'
import { relatedScore } from './dialogue-context.js'

export function activeLabMember(db: DatabaseSync, labId: string, memberId: string) {
  return !!db.prepare(`SELECT 1 FROM effective_lab_memberships e
    JOIN auth_accounts a ON a.member_id=e.member_id AND a.disabled=0
    WHERE e.lab_id=? AND e.member_id=?
      AND NOT EXISTS(SELECT 1 FROM personal_spaces p WHERE p.lab_id=e.lab_id)`).get(labId, memberId)
}

export function assistantLabDirectory(db: DatabaseSync, labId: string, viewerId: string, query = '') {
  if (!activeLabMember(db, labId, viewerId)) return undefined
  const lab = db.prepare('SELECT name FROM labs WHERE id=?').get(labId)!
  // This is the human contact card's published capability field. Personal
  // descriptions, memory, availability and agent profiles are excluded.
  const members = db.prepare(`SELECT m.id,m.display_name,m.version,
      (SELECT p.capability_description FROM chat_contacts c JOIN chat_contact_profiles p ON p.contact_id=c.id
       WHERE c.owner_id=m.id AND c.principal=m.id AND c.lab_id=m.lab_id AND c.kind='human'
       ORDER BY c.id LIMIT 1) AS capability
    FROM effective_lab_memberships e JOIN members m ON m.id=e.member_id
    JOIN auth_accounts a ON a.member_id=m.id AND a.disabled=0
    WHERE e.lab_id=? ORDER BY m.id`).all(labId).map(row => ({
    id: String(row.id), displayName: String(row.display_name), version: Number(row.version),
    capabilityDescription: typeof row.capability === 'string' && row.capability.trim() ? row.capability.trim() : null,
  }))
  const ordered = query ? members.map(member => ({ member, score: relatedScore(`${member.displayName} ${member.capabilityDescription ?? ''}`, query) }))
    .sort((a,b) => b.score-a.score || Number(!!b.member.capabilityDescription)-Number(!!a.member.capabilityDescription))
    .map(({member}) => member) : members
  return { labId, labName: String(lab.name), members: ordered }
}
