import type { ChatService } from './chat.js'
import { unquotedOwnerText } from './assistant-workbench-intent.js'

const writeOriginal = new RegExp([
  String.raw`(?:覆盖|覆写|写回|替换(?:掉)?|直接保存到|直接更新)\s*(?:这份|那份|此前的|已有的?|旧版(?:的)?)?(?:原件|原稿|原文档|原文件|原版|原来的?(?:文件|版本|文档|稿件)|上一版|旧稿|旧文件)(?!的|里|内|中|标题|正文|段落|内容|字)`,
  String.raw`(?:覆盖|覆写|写回)\s*(?:[^，,。；;\n]{0,120}\.[a-z]{2,5}\b|(?=[，,。；;！!\n]|$))`,
  '原地(?:改|修|编辑|更新|保存|替换|写回)|在(?:这份|那份|当前)?原(?:件|文件|文档|稿)(?:上|里|中)(?:直接)?(?:改|修|编|更新)',
  String.raw`\b(?:overwrite|in[- ]place|replace (?:the )?original)\b`,
].join('|'), 'giu')
const sendAction = '发送|发|转发|转交|分发|分享|共享|提交|交付|交回|交|投递|邮寄|寄|传|上传|同步|推送|发布|公开|投稿|抄送'
const privateDestination = String.raw`我(?:自己|本人)?(?=$|[\u3000\s，,。；;！!]|(?:看|查看|使用|验收|审阅|校对|就好))|本人|自己|这里|(?:这|本)(?:次|条|段|个|里)?(?:原)?(?:私聊|对话|消息|聊天)|原(?:来的)?(?:私聊|对话)|个人(?:工作台|任务|私有资料库)`
const otherDestination = '(?:课题组|项目|工作|团队|班级|聊天|会议)?群(?:里|内|聊|组)?|课题组|团队|导师|同事|对方|他人|老师|管理员|所有人|邮件|邮箱|网盘|共享目录|公开链接|公网'
const shareOutside = new RegExp([
  `(?:${sendAction})(?:给|到|至|向|在)(?!\\s*(?:${privateDestination}))`,
  `(?:${sendAction})\\s*(?:一?下\\s*)?(?:${otherDestination})`,
  '外发(?=$|[，,。；;！!]|\\s|链接|文件)|群发|对外(?:发送|发布|公开|共享|分享)|(?:上传|同步|发布|公开|投稿|抄送)(?=$|[，,。；;！!])',
  '\\b(?:publish|forward|distribute|upload|post)\\s+(?:it|(?:this|the)\\s+(?:file|result|copy|document)|externally)\\b',
  '\\b(?:email|send|share|submit|deliver)\\b[^,.;\\n]*\\b(?:to|with)\\b(?!\\s+(?:me\\b|this (?:chat|conversation)\\b|my private\\b))',
].join('|'), 'giu')
const negative = /(?:不要|别|不用|不必|无须|无需|不得|禁止|切勿|不(?:要再|再)?|\b(?:never|don't|do not|without|no))\s*(?:再|去|实际|直接|真的|真的去|将其|把它|帮我|替我|也|另行|ever\s+)*\s*$/iu

function hasPositiveAction(text: string, action: RegExp) {
  return [...text.matchAll(action)].some(match => !negative.test(text.slice(0, match.index)))
}

/** The workbench only produces a private copy. Requests with wider effects
 * require a separate, explicit decision even if the client uses an older protocol. */
export function assistantWorkbenchImpact(instructions: string) {
  const owner = unquotedOwnerText(instructions, true)
  const overwrite = hasPositiveAction(owner, writeOriginal) || /不要另存|\bwithout (?:saving|creating) (?:a )?copy\b/iu.test(owner)
  const external = hasPositiveAction(owner, shareOutside)
  return { overwrite, external }
}

export function requiresAssistantExecutionApproval(instructions: string) {
  const { overwrite, external } = assistantWorkbenchImpact(instructions)
  return overwrite || external
}

export const assistantRiskApprovalReply = '这次要求涉及外发或改动原件。请预览委托，选择只生成个人副本或取消。'

export function assistantExecutionAwaitingApproval(s: ChatService, taskId: string) {
  return s.db.prepare("SELECT json_extract(document,'$.assistantExecutionPending') AS pending FROM personal_work_tasks WHERE id=? AND owner_id=?")
    .get(taskId, s.c.actor.id)?.pending === 1
}
