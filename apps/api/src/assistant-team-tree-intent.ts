import { explicitTodoDestination } from './assistant-todos.js'
import { unquotedOwnerText, workbenchArtifactRequest, personalFileDelegationRequest } from './assistant-workbench-intent.js'

// Route only structural additions. The model interprets the hierarchy from the
// current owner's words and the selected team's visible tree, never from this gate.
export function teamTreeRequest(text: string) {
  const owner = unquotedOwnerText(text)
  if (!owner || explicitTodoDestination(owner) || workbenchArtifactRequest(owner) || personalFileDelegationRequest(owner)) return false
  const polite = /^(?:请问\s*)?(?:你)?(?:能不能|能否|可以|可不可以)\s*(?:帮我|替我|把|将)|^(?:can|could) you\b/iu.test(owner)
  if (!polite && (/^(?:如果|假如|假设|比如|例如|举例|我想知道|我想问|请问|你觉得|如何|怎么|是否|能不能|可不可以)|^(?:what|how|if|suppose)\b/iu.test(owner) || /[？?]/u.test(owner))) return false
  if (/(?:怎么|如何|是否|该不该|建议怎么|好不好)|(?:^|[，。；\n])\s*(?:请\s*)?(?:先|暂时)?(?:不要|别|取消|不用|停止)\s*(?:加|新增|建|创建|安排|整理|保存|记|列|生成)|只(?:想)?(?:讨论|想了解|是举例)/u.test(owner)) return false
  const hierarchy = /(?:团队任务(?:树|全景)?|课题组(?:任务(?:树|全景)?|规划)|实验室(?:任务|规划)|任务树|组会全景)/u
  const arrangement = /(?:整理|规划|梳理|拆成|搭|建|创建|新增|添加|加|安排|列出|录入|记下|补充|下设|分成|下面分)/u
  if (/(?:分配给|指派给|派给|交给|委托给|让[^。！？\n]{1,40}负责)|(?:安排|确定|完成)(?:团队|课题组)?(?:成员)?分工/u.test(owner) && !/(?:任务树|全景)/u.test(owner)) return false
  const nestedAddition = /(?:下面|下边|之下|底下|下设|(?:项目|课题|方向|任务)下)\s*(?:先\s*)?(?:新?(?:增|加)|添|补|安排|建|列)(?:[^。！？\n]{0,40})/u
  const labDescription = /(?:实验室|课题组|我们组|团队)/u.test(owner) && /(?:下面|下边|下设|分为|分成|分两个|分三个)/u.test(owner) && /方向/u.test(owner)
  const directAdd = /(?:给|在|为)[^。！？\n]{1,80}(?:项目|项目申报|课题|研究方向|任务树)(?:下面|下|中|里)?(?:先\s*)?(?:加|添加|新增|补充|安排)[^。！？\n]{0,30}(?:件事|任务|方向|项目)|(?:把|将)[^。！？\n]{1,100}(?:放|加|挂|列|纳)(?:到|进|入)[^。！？\n]{0,80}(?:项目|课题|方向|任务树)[^。！？\n]{0,40}(?:下面|下边|之下|下)/u
  return hierarchy.test(owner) && arrangement.test(owner) || labDescription && arrangement.test(owner) || directAdd.test(owner) ||
    nestedAddition.test(owner) && (/(?:国自然|项目|课题|研究方向|任务|实验室|课题组)/u.test(owner) || /(?:下面|下边|之下)(?:先)?(?:新增|加|添加|补充)(?:[一二两三四五六七八九十\d]+)(?:件事|项任务|个任务|个方向|个项目)/u.test(owner)) ||
    /\b(?:add|create|organize|arrange|draft)\b[^.!?\n]{0,100}\b(?:team task tree|laboratory task tree|research directions)\b/iu.test(owner)
}
