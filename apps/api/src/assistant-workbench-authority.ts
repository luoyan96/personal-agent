import type { ChatService } from './chat.js'

export function requiresAssistantExecutionApproval(s:ChatService,turnId:string){
  return s.c.taskExecutionV1||s.db.prepare("SELECT json_extract(request_json,'$.taskExecutionV1') AS enabled FROM chat_turns WHERE id=?").get(turnId)?.enabled===1
}

export function assistantExecutionAwaitingApproval(s:ChatService,taskId:string){
  return s.db.prepare("SELECT json_extract(document,'$.assistantExecutionPending') AS pending FROM personal_work_tasks WHERE id=? AND owner_id=?").get(taskId,s.c.actor.id)?.pending===1
}
