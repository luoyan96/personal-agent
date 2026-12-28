import { z } from 'zod'
import { ModelReplyText } from '@research-agent-platform/contracts'

type Blocker = {title:string;reason:string}

const workTextEnvelope = z.strictObject({kind:z.literal('work'),content:ModelReplyText})

export function projectExecutionReplyText(text: string) {
 const body=text.trim().replace(/^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu,'$1')
 if (!body.startsWith('{')) return text
 try {
  return workTextEnvelope.safeParse(JSON.parse(body)).data?.content ?? text
 } catch {
  return text
 }
}

const inlineResultLimit=500
const internalDiagnostic=/\b(?:BUDGET_EXCEEDED|OUTPUT_LIMIT|MODEL_UNAVAILABLE|INVALID_MODEL_OUTPUT|MODEL_FAILED|LEASE_EXPIRED_USAGE_UNCERTAIN|AUTHORITY_CHANGED|INPUT_CHANGED|INVALID_REVIEW|OWNER_DECISION|CORRECTION_LIMIT|FORBIDDEN|NOT_FOUND|INVALID_STATE|RATE_LIMITED)\b|<\/?untrusted_result>|```(?:json\s|\s*\{)/i
const internalOnly=/^(?:[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+(?:[.:：]\s*.*)?|(?:Error|Exception):[^\n]*|\s*(?:```(?:json)?\s*)?\{\s*"(?:assessment|error|failure|stack|projectExecution)"\s*:[\s\S]*\})$/u

export function projectReportLabel(title:string){
 return internalDiagnostic.test(title)?'这项工作':title.replace(/\s+/g,' ').trim().slice(0,80)||'这项工作'
}

export function usableProjectResult(text:string|null){
 return !!text?.trim()&&!internalOnly.test(text.trim())&&!/^\s*<untrusted_result>/i.test(text)
}

export function projectInlineResult(text:string){
 const result=text.trim()
 return result&&result.length<=inlineResultLimit&&!internalDiagnostic.test(result)&&usableProjectResult(result)?result:null
}

export function projectResultConclusion(text:string){
 const paragraphs=text.trim().split(/\r?\n/)
 for(const paragraph of paragraphs){
  const line=paragraph.trim()
  if(!line||/^[#`|]|^【[^】]+】$/.test(line)||internalDiagnostic.test(line))continue
  const sentence=line.match(/^.{12,160}?[。！？.!?](?=\s|$|\p{Script=Han})/u)?.[0]??line
  if(sentence.length>=12&&sentence.length<=160&&!internalOnly.test(sentence))return sentence
 }
 return null
}

export function workbenchBlockerText(failure:string|null|undefined){
 switch(failure){
  case 'missing_input': return '需要确认原件或模板。请在资料库中选中有权使用的原件，再交代这项工作。'
  case 'authority_changed': return '工作台已无法读取本次授权的资料。请重新选择有权使用的文件。'
  case 'unsupported_input': return '工作台无法读取这份原件。请提供受支持格式的文件。'
  case 'execution_stopped': return '工作台执行已停止。可以打开任务查看现有进度。'
  case 'execution_failed': return '工作台执行中断，尚未交付文件。可以打开任务查看运行记录。'
  default: return '工作台尚未交回符合要求的文件。可以打开任务查看缺少的成果。'
 }
}

export function projectBlockerText(failure:string|null,phase?:'work'|'review'|'correction',question?:string|null){
 if((failure==='OWNER_DECISION'||failure==='WAITING_INPUT')&&question){
  // Only surface a short question. A review can also contain a draft, claims
  // about earlier work, and diagnostics that belong to its private record.
  const trimmed=question.trim()
  const prompt=trimmed.match(/[^。！？.!?\r\n]+[？?]$/u)?.[0].trim()??trimmed.match(/(?:^|[。！？.!?\r\n])\s*((?:请|Please\b)[^。！？.!?\r\n]{4,150}[。.]?)$/iu)?.[1]
  if(prompt&&prompt.length<=180&&!internalDiagnostic.test(prompt))return prompt
 }
 switch(failure){
  case 'BUDGET_EXCEEDED': return phase==='review'?'核对达到运行限额，稿件仍待核对。可以缩小这次需要核对的范围。':'本次处理达到运行限额，尚未交付。可以缩小这一项的范围。'
  case 'MODEL_UNAVAILABLE': return '用于处理这项工作的模型暂时不可用。请在模型设置中检查连接。'
  case 'AUTHORITY_CHANGED': case 'FORBIDDEN': case 'NOT_FOUND': case 'INPUT_CHANGED':
   return '本次所用资料或助理已无法访问。请确认要用的资料和负责这项工作的助理。'
  case 'HUMAN_INPUT_MISSING': return '还缺可核实的交付。请提供当前原稿或确认负责人。'
  case 'OWNER_DECISION': case 'WAITING_INPUT': return '还缺一项必要信息。请补充原始资料或说明这一项的要求。'
  case 'CORRECTION_LIMIT': return '修改后的稿件仍有未解决的问题。请确认这一项的修改要求。'
  case 'INVALID_REVIEW': return '稿件的核对尚未得到明确结论。可以打开任务查看当前状态。'
  default: return phase==='review'?'稿件的核对中断。可以打开任务查看当前状态。':'本次处理未完成。可以打开任务查看当前状态。'
 }
}

export function projectBlockedReport(title:string,blockers:Blocker[],draftCount:number,deadline:boolean){
 const shown=blockers.slice(0,3).map(({title,reason})=>`「${projectReportLabel(title)}」${reason}`)
 if(blockers.length>shown.length)shown.push(`任务中还有 ${blockers.length-shown.length} 项待处理。`)
 const status=deadline?'已到约定时间，还有事项待处理。':'还有事项待处理。'
 return `「${projectReportLabel(title)}」${status}${draftCount?`已有 ${draftCount} 项稿件。`:''}\n\n${shown.join('\n')}`
}

export function projectReadyReport(title:string,deliverable:string,linkedTaskCount:number,reviewConclusion?:string){
 const result=deliverable.trim(),label=projectReportLabel(title),inline=projectInlineResult(result)
 if(inline)return `「${label}」的结果已整理好，待你确认。\n\n${inline}`
 if(result){
  const conclusion=projectResultConclusion(result)||(reviewConclusion&&projectResultConclusion(reviewConclusion))
  return `「${label}」的结果待你确认。${conclusion?`\n\n${conclusion}`:''}\n\n可以打开任务查看正文。`
 }
 if(linkedTaskCount)return `「${label}」的关联任务已确认交付，可以打开任务查看。`
 return `可以打开「${label}」查看当前状态。`
}
