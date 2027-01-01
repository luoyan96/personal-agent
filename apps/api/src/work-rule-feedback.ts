import { Deliverable, type WorkRule, type WorkRuleFeedback } from '@research-agent-platform/contracts'
import type { z } from 'zod'
import type { Collaboration } from './collaboration.js'
import { ApiError } from './errors.js'

type FeedbackRef=z.infer<typeof WorkRuleFeedback>

function authorizedFeedback(c:Collaboration,deliveryId:string){
  try {
    const delivery=c.deliverable(deliveryId)
    const task=c.task(delivery.taskId)
    const review=delivery.review
    if(task.status==='cancelled'||!review?.comment.trim()||review.revision!==delivery.revision)return undefined
    const ref:FeedbackRef={taskId:task.id,deliveryId,revision:delivery.revision,version:delivery.version}
    return {ref,planId:task.planId,text:review.comment.trim().slice(0,1000)}
  } catch(error) {
    if(error instanceof ApiError&&['NOT_FOUND','FORBIDDEN'].includes(error.code))return undefined
    throw error
  }
}

export function workRuleFeedback(c:Collaboration,projectId?:string){
  const visible=c.visible('lab')
  return c.db.prepare(`SELECT d.id FROM deliverables d JOIN (SELECT t.id ${visible.sql} AND acl.access='full'
    AND (t.plan_id=? OR ? IS NULL) AND t.status!='cancelled') v ON v.id=d.task_id
    WHERE length(trim(json_extract(d.document,'$.review.comment')))>0
    ORDER BY json_extract(d.document,'$.review.at') DESC,d.id LIMIT 16`).all(...visible.values,projectId??null,projectId??null)
    .flatMap(row=>{const feedback=authorizedFeedback(c,String(row.id));return feedback?[feedback]:[]}).slice(0,8)
}

export function workRuleFeedbackCurrent(c:Collaboration,rule:WorkRule){
  return !rule.suggestion||rule.suggestion.feedback.every(ref=>{
    const current=authorizedFeedback(c,ref.deliveryId)
    return current&&current.ref.taskId===ref.taskId&&current.ref.revision===ref.revision&&
      current.ref.version===ref.version&&(rule.scope!=='project'||rule.scopeId===current.planId)
  })
}

/** Approved rule wording is shared by its stated scope. Evidence references keep their original authority. */
export function workRuleWithVisibleFeedback(c:Collaboration,rule:WorkRule){
  if(workRuleFeedbackCurrent(c,rule))return rule
  const {suggestion:_suggestion,...visible}=rule
  return visible
}

export function workRuleEvidenceExists(db:Collaboration['db'],rule:WorkRule){
  return !rule.suggestion||rule.suggestion.feedback.every(ref=>{
    const row=db.prepare("SELECT d.document FROM deliverables d JOIN tasks t ON t.id=d.task_id WHERE d.id=? AND d.task_id=? AND t.status!='cancelled'").get(ref.deliveryId,ref.taskId)
    const current=row&&Deliverable.parse(JSON.parse(String(row.document)))
    return current&&current.version===ref.version&&current.revision===ref.revision&&!!current.review?.comment.trim()
  })
}
