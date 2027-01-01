import { InsightEvidence, type ReviewBinding } from '@research-agent-platform/contracts'
import type { Collaboration } from './collaboration.js'
import { ApiError, fail } from './errors.js'
import { taskRuleProjectIds } from './constitution-context.js'

export function reviewEvidence(c: Collaboration, deliveryId: string, binding: ReviewBinding) {
  const delivery = c.deliverable(deliveryId)
  const task = c.task(delivery.taskId)
  c.teamCoordination.checkPendingReview(task, delivery, {
    expectedVersion: binding.deliveryVersion, expectedTaskVersion: binding.taskVersion, revision: binding.revision,
  })
  const review = c.teamCoordination.reviewBinding(delivery.id)
  if (!review || review.session.id !== binding.reviewSessionId || review.reviewerId !== c.actor.id) fail('FORBIDDEN')
  c.checkVersion(review.session.revision, delivery.revision)
  c.checkVersion(review.session.deliverableVersion, delivery.version)
  const evidence: InsightEvidence[] = []
  const gaps = new Set<string>()
  const add = (kind: InsightEvidence['sourceKind'], title: string, detail: string, revision = delivery.revision, artifactId?: string) => {
    if (detail.length > 1200) gaps.add('部分文字仅核对可见节选。')
    evidence.push({ ref: `e${evidence.length + 1}`, sourceKind: kind, title, detail: detail.trim().slice(0, 1200) || '没有填写内容',
      ...(artifactId ? { artifactId } : {}), revision, taskId: task.id })
  }
  add('requirement', '验收要求', task.acceptanceCriteria)
  add('requirement', '任务目标', task.goal)
  add('delivery', '本次提交说明', delivery.summary)
  const priorId = c.db.prepare('SELECT id FROM deliverables WHERE task_id=? AND revision<? ORDER BY revision DESC LIMIT 1')
    .get(task.id, delivery.revision)?.id
  const prior = priorId ? c.deliverable(String(priorId)) : undefined
  if (prior) {
    add('delivery', '上一版提交说明', prior.summary, prior.revision)
    if (prior.review?.comment.trim()) add('prior_review', '上一版审阅意见', prior.review.comment, prior.revision)
  }
  const files = delivery.artifactRefs.slice(0, 8)
  let bytes = 0
  const fileVersions: unknown[] = []
  const eligibleFiles = new Set<string>()
  for (const id of files) {
    try {
      const { model } = c.coordination.artifact(id)
      const snapshot = c.db.prepare('SELECT artifact_version FROM deliverable_artifacts WHERE deliverable_id=? AND artifact_id=?')
        .get(delivery.id, id)
      if (model.taskId !== task.id || model.version !== snapshot?.artifact_version) fail('NOT_FOUND')
      eligibleFiles.add(id)
      fileVersions.push([id, model.version, model.sha256])
      let content = ''
      if (model.mediaType === 'text/plain' && model.size <= 64_000 && bytes < 4000) {
        try {
          const plain = c.coordination.handlers.content({ params: { id }, body: null, query: {}, headers: {} })
          const excerpt = new TextDecoder('utf-8', { fatal: true }).decode(plain as Uint8Array).trim()
          const length = Math.min(800, 4000 - bytes)
          content = excerpt.slice(0, length)
          bytes += content.length
          if (excerpt.length > content.length) gaps.add('部分附件仅核对可见节选。')
        } catch (error) {
          if (!(error instanceof ApiError) && !(error instanceof TypeError)) throw error
          gaps.add('部分文本附件暂时无法读取。')
        }
      }
      const same = prior && c.db.prepare('SELECT 1 FROM deliverable_artifacts WHERE deliverable_id=? AND artifact_id=? AND artifact_version=?')
        .get(prior.id, id, model.version)
      if (!content) gaps.add('部分附件仅核对文件记录，原件内容需要人工检查。')
      add('artifact', model.filename, [
        same ? '上一版使用了同一附件版本。' : prior ? '上一版没有使用这个附件版本。' : '当前版本提交的附件。',
        content ? `已读取文本：${content}` : '已核对版本记录，未读取原件内容。',
      ].join(' '), delivery.revision, id)
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'NOT_FOUND') throw error
      gaps.add('部分提交附件当前无权读取或版本已不可用。')
    }
  }
  if (delivery.artifactRefs.length > files.length) gaps.add('附件数量较多，本次仅核对所列文件。')
  if (prior) {
    const removed = prior.artifactRefs.filter(id => !delivery.artifactRefs.includes(id)).length
    if (removed) add('delivery', '附件清单差异', `上一版有 ${removed} 项附件没有在本版继续提交。`)
  }
  for (const source of delivery.sources.slice(0, 12)) {
    if (source.kind === 'artifact' && !eligibleFiles.has(source.locator)) {
      gaps.add('部分引用对应的附件版本未能核实。')
      continue
    }
    if (source.kind === 'url') {
      gaps.add('外部引用的原文及其结论需要人工核对。')
      add('citation', source.label, '提交记录包含外部链接，未读取外部原文。')
    } else if (source.kind === 'artifact') {
      add('citation', source.label, '引用指向本版可读取的附件版本。', delivery.revision, source.locator)
    } else {
      gaps.add('文字引注的出处需要人工核对。')
      add('citation', source.label, '提交记录包含文字引注。')
    }
  }
  if (delivery.sources.length > 12) gaps.add('引用数量较多，本次仅核对所列引用。')
  return { evidence, gaps: [...gaps], projectIds:taskRuleProjectIds(c.db,task), versions: [task.version, delivery.version, review.session, prior?.version, fileVersions] }
}
