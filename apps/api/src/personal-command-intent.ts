// These are vetoes on automatic writes. Check the complete user message before
// stripping prefixes, splitting clauses, or extracting a time or preference.
const nonLiteral = /举(?:个|一个)?例|示例|打(?:个|一个)?比方|(?:只是|仅是|仅供|这是|以下是|用来)(?:一段)?(?:引用|转述)|比如|例如|假如|假设|如果|不是真的|\b(?:for example|hypothetically|suppose)\b/iu
export const managementQuestion = /[?？]|(?:吗|么|嘛|是否|可不可以|能不能|要不要|好不好|行不行|可以不|是不是|对不对|成不成|能否|可否|可好)(?=\s*(?:[。.!！；;，,]|$))/u
const memoryRefusal = /(?:不要|别|不用|无需|不必|不需要|不想|不准|禁止|不能|暂不|不)(?:\s|再|先|真的|实际|帮我|长期|永久){0,4}(?:[把将].{0,30})?(?:存(?:储|放|进|入|到)?|保[存留]|记(?:住|录|忆|下|入)|写(?:入|进)|删除|删掉?|撤回|清除|忘记|持久化|进长期记忆)|(?:长期记忆|记忆|偏好)(?:中|里)?\s*(?:不用|无需|别|不要|先不|暂不)(?:保存|存|记录|删除|写入|撤回)|\b(?:do not|don['’]t|never)\s+(?:save|remember|store|record|delete|forget)\b/iu
const temporaryMemory = /(?:这(?:一)?次|本(?:次|轮|条|回)|这(?:轮|回)|临时|一次性|仅限当前|只限当前|仅这|只这|暂时|\b(?:this (?:time|reply|response|turn|message)|for now|one[- ]off)\b)/iu
const followupRefusal = /(?:不要|别|不用|无需|不必|不需要|不想|不准|禁止|不能|暂不|不)(?:\s|再|先|真的|实际|帮我|自动|给我){0,5}(?:[把将].{0,30})?(?:提醒|跟进|设置|设定|安排|创建|启动|执行|运行|建(?:立)?(?:任|定时)|定时|自动化|生成.{0,10}(?:提醒|定时|周期))|(?:取消|停止|暂停)(?:这(?:个|条|次)?|该|所有|\s)*(?:提醒|跟进|定时|周期|计划|任务)|(?:^|[，,。；;\n])\s*(?:但|不过|只是)?\s*(?:先)?(?:别|不要|不用|暂不)(?:做|设|建|开)|\b(?:do not|don['’]t|never)\s+(?:schedule|remind|execute)\b/iu
const quoted = /^\s*(?:(?:请)?记住\s*[:：]?\s*)?(?:[「『“"'`>]|(?:附件|文档|材料|原文|摘录|引用)(?:文字|内容|中|里)?\s*(?:写着|写道|说|如下|为|是|[:：]))/u

export function memoryWriteRefused(text: string) {
  return memoryRefusal.test(text) || temporaryMemory.test(text) || nonLiteral.test(text) || quoted.test(text) || managementQuestion.test(text) ||
    (/提醒|跟进|定时|周期任务/u.test(text) && followupRefusal.test(text))
}

export function followupWriteRefused(text: string) {
  return followupRefusal.test(text) || nonLiteral.test(text) || quoted.test(text) || managementQuestion.test(text) ||
    (/记忆|偏好|记住|持久化/u.test(text) && memoryRefusal.test(text)) ||
    /(?:先|暂时)?(?:只|仅)(?:需|要)?(?:讨论|询问|了解|看看|问问)|(?:是否|能否|能不能|可不可以|要不要)(?:.{0,10})(?:提醒|设置|执行|安排|定时)/u.test(text)
}

// Ordinary feedback can include legitimate negative content or a general
// research example. Suppress learning from declined management requests, not
// from every question or every occurrence of a temporary word.
export function declinedPersonalManagement(text: string, completionOnly = false) {
  const memory = /记住|长期记忆|忘记|删除记忆|纠正记忆|更正记忆|偏好|称呼|叫我|回复|回答|交流方式|说话方式|沟通方式|\b(?:remember|preference)\b/iu
  const followup = /提醒|跟进|定时|周期任务|(?:每天|每周|每个?工作日)|\b(?:remind|schedule)\b/iu
  const directMemory = /^(?:请)?(?:记住|忘记|删除记忆|(?:纠正|更正)(?:我的)?(?:偏好|记忆)|(?:调整|纠正|更正)(?:你的)?(?:交流方式|说话方式|沟通方式)|以后(?:请)?(?:回复|回答|叫我|称呼我|写作|分析|处理材料|(?:和我|跟我)(?:聊天|交流|讨论)))/u
  // Explicitly closing an existing thread is allowed to use a refusal to
  // follow it up. Quoted, tentative or memory-prohibited sources remain out.
  if(completionOnly)return memoryRefusal.test(text)||nonLiteral.test(text)||quoted.test(text)||managementQuestion.test(text)
  return memoryRefusal.test(text) || (memory.test(text) && (nonLiteral.test(text) || quoted.test(text) || managementQuestion.test(text))) ||
    (directMemory.test(text.trim()) && memory.test(text) && temporaryMemory.test(text)) ||
    (followup.test(text) && followupWriteRefused(text))
}
