import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { WorkbenchArtifactFormat } from '@research-agent-platform/contracts'

const outputNames: Record<WorkbenchArtifactFormat, RegExp> = {
  pptx: /(?<![\w.])(?:pptx?|powerpoint)(?!\w)|幻灯片|演示文稿/iu,
  docx: /(?<![\w.])(?:docx|word)(?!\w)/iu,
  xlsx: /(?<![\w.])(?:xlsx|excel)(?!\w)|工作簿/iu,
  pdf: /(?<!\w)pdf(?!\w)/iu,
  tex: /(?<!\w)(?:latex|tex)(?!\w)/iu,
}
const extensionNames: Record<WorkbenchArtifactFormat, RegExp> = {
  pptx: /\.pptx\b/iu, docx: /\.docx\b/iu, xlsx: /\.xlsx\b/iu, pdf: /\.pdf\b/iu, tex: /\.tex\b/iu,
}
const unsupported = /(?:\.(?:ppt|doc|xls|csv|md|txt|odt|odp|ods|pages|key|numbers|zip|png|svg)|\b(?:csv|markdown|odt|odp|ods|keynote|svg|png|zip)\b)(?!\w)/iu
const fileNoun = /(?:文件|附件)(?!的?(?:列表|名称|路径|地址|内容|格式|大小|信息|版本|目录|清单|摘要))|\b(?:file|attachment)\b/iu
const nonFileResult = /^\s*(?:的?\s*(?:提纲|大纲|结构|思路|文案|内容建议|教程|方法|步骤|怎么|修改意见|模板示例|代码示例)|(?:outline|tips|structure|tutorial)\b)/iu
const creation = /(?:生成|制作|新建|创建|导出|输出|转成|制成|做成|整理成|改成|写成|写一|做(?!法)|交付|\b(?:create|generate|produce|export|make|build|convert\b[^，,。；;\n]{0,120}?\b(?:to|as)|deliver)\b)/iu
const documentWorkspace = '(?:(?:文档|文件)(?:的)?(?:修改(?:和?查看|审阅)?|编辑|修订|审阅)|(?:修改(?:和?查看)?|编辑|修订|审阅)(?:文档|文件))(?:的)?(?:任务|工作区)'
const paperWorkspace = '(?:论文(?:的)?(?:写作|撰写)|(?:写|撰写)论文)(?:的)?工作区'
const workbenchLocation = '(?:(?:在|去)(?:桌面)?工作台(?:上(?:面)?|里(?:面)?)?\\s*)?'
const documentWorkspaceCommand = new RegExp(`^${workbenchLocation}(?:来|做|建|新建|建立|创建|创立|开|开设|安排)(?:一个|一项|个|项)?\\s*${documentWorkspace}$`, 'u')
const createRequestedWorkspace = /^(?:(?:请)?(?:帮|替|给)我|请)\s*(?:建|新建|建立|创建|创立|开|开设)(?:一个|一项|个|项)$/u
const paperWorkspaceCommand = new RegExp(`^${workbenchLocation}(?:建|新建|建立|创建|开|开设|准备)(?:一个|个)?\\s*${paperWorkspace}$`, 'u')
const workspaceMention = new RegExp(`${documentWorkspace}|${paperWorkspace}`, 'u')
const workbench = '(?:桌面)?工作台(?:上(?:面)?|里(?:面)?)?'
const currentAttachment = '(?:(?:这|刚(?:才)?发的|刚(?:才)?读的)(?:个|份)?(?:网页|文件|文档|附件)?|(?:这个|这份|它|原件))'
const webpageEdit = `(?:在|到|去)${workbench}\\s*(?:(?:做|进行)(?:一个|一次|个)?\\s*网页(?:的)?(?:修改|编辑)|(?:修改|改|编辑)(?:一下)?\\s*(?:这个|这份|该)?\\s*网页)`
const attachmentHandoff = `(?:(?:把|将)\\s*${currentAttachment}\\s*)?(?:放|弄|移|转|带|送|拿|搬|加)(?:到|进|入)\\s*${workbench}(?:去)?`
const webpageEditCommand = new RegExp(`^${webpageEdit}$`, 'u')
const attachmentHandoffCommand = new RegExp(`^${attachmentHandoff}$`, 'u')
const attachmentHandoffMention = new RegExp(`${webpageEdit}|${attachmentHandoff}`, 'u')
const requestFor = /^(?:(?:请)?给我|我要|我想要|我需要|i need)\s*(?=一(?:版|份|个|件)|\b(?:a|an)\b|(?:pptx?|powerpoint|word|docx|excel|xlsx|pdf|latex|tex)(?!\w)|文件|工作簿|幻灯片|演示文稿)/iu
const reverseCreation = /(?:做出来|写出来|制作好|生成出来|导出来|准备好|做好)\s*$/u
const nonRequest = /^(?:(?:我想问|请问|先)?(?:你)?(?:是否|能否|能不能|能|可以|会不会|会|支持|如何|怎么)|(?:请|帮我|我想)?(?:解释|说明|介绍|讲讲|告诉我|想了解|研究)\s*(?:如何|怎么|是否|能否|能不能)|(?:假如|如果|假设|比如|例如|举个例子|只是举例|只(?:想了解|想问|是|问|需讨论))|(?:can|could)\s+(?:you|it|the app)\s+|(?:do|does)\s+.+\bsupport\b|(?:how|what|whether|if|suppose|for example|just asking)\b)/iu
const politeRequest = /^(?:请问)?(?:你)?(?:能否|能不能|能|可以)\s*(?:帮我|替我|为我)|^(?:can|could)\s+you\s+help\s+me\b/iu
const withdrawn = /(?:^|[，,。；;\n])\s*(?:但|不过|只是|其实)?\s*(?:请|先|暂时)*\s*(?:(?:不要|不用|别|不必|无需|取消)\s*(?:做|制作|生成|新建|创建|导出|输出|交付|文件|(?:pptx?|docx|xlsx|pdf|tex)\b)|只(?:要|需要)(?:提纲|思路|讨论)|(?:don't|do not)(?:\s+need)?\s+(?:make|generate|create|export)|no\s+file)/iu
const inputExtensions = '(?:pdf|docx?|xlsx?|pptx?|tex|txt|md|csv|html?|odt|odp|ods|png|svg|jpe?g)'
const filenameOnly = new RegExp(`^[^/\\\\<>\\r\\n]{1,180}\\.${inputExtensions}$`, 'iu')
const workspaceLibraryQualifier = /^(?:助理已获准访问的)?资料库(?:里|中)?的\s*/u
const namedSource = new RegExp(`(?:^|[\\s/\\\\、，,;；:：]|以及|和|及|与)(?:["“‘'\x60]([^"”’'\x60/\\\\<>\\r\\n]{1,180}\\.${inputExtensions})["”’'\x60]|([\\p{L}\\p{N}_-][\\p{L}\\p{N}_.()-]{0,150}?\\.${inputExtensions}))(?=$|[^A-Za-z0-9_])`, 'giu')

export function unquotedOwnerText(text: string, keepFilenames = false) {
  return text.replace(/^\s*>[^\n]*$|```[\s\S]*?```|`[^`]*`|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/gmu,
    quoted => keepFilenames && !quoted.trimStart().startsWith('>') && filenameOnly.test(quoted.slice(1, -1)) ? quoted : '').trim()
}

// A request to arrange a workspace is independent of the intended file format.
// Match a complete current instruction, rather than inferring tool authority
// from a question, a quoted sentence or a reference to an earlier conversation.
export function assistantWorkspaceRequest(text: string): 'document' | 'paper' | 'webpage' | 'handoff' | undefined {
  const owner = unquotedOwnerText(text)
  const polite = /^(?:请问)?(?:你)?(?:能否|能不能|能|可以)\s*(?:帮|替)我\s*/u
  const request = polite.test(owner) ? owner.replace(polite, '').replace(/[。！？!?]+$/u, '').trim() : owner.replace(/[。！!]+$/u, '').trim()
  if (withdrawn.test(request)) return undefined
  const prefix = /^(?:(?:请)?(?:帮|替|给)我|请|我想(?:要)?|我要|我需要)?\s*/u
  const command = request.replace(prefix, '')
  if (documentWorkspaceCommand.test(command)) return 'document'
  if (paperWorkspaceCommand.test(command)) return 'paper'
  if (webpageEditCommand.test(command)) return 'webpage'
  if (attachmentHandoffCommand.test(command)) return 'handoff'
  const [first, second, ...rest] = request.split(/[，,。；;\n]/u).map(part => part.trim()).filter(Boolean)
  if (!rest.length && first && second && assistantWorkspaceRequest(first) === 'document' &&
      (createRequestedWorkspace.test(second) || assistantWorkspaceOriginalName(second))) return 'document'
  // The unquoted form above removes quoted basenames along with quoted prose.
  const [commandText, sourceText, ...tail] = text.split(/[，,。；;\n]/u).filter(part => part.trim())
  if (!tail.length && commandText && sourceText && assistantWorkspaceRequest(commandText) === 'document' && assistantWorkspaceOriginalName(sourceText)) return 'document'
  return undefined
}

/** Only an explicit basename or a direct answer identifying that basename. */
export function assistantWorkspaceOriginalName(text: string): string | undefined {
  const value = workspaceOriginalAnswer(text).replace(workspaceLibraryQualifier, '')
  const quoted = /^(?:“([^”]+)”|「([^」]+)」|《([^》]+)》|"([^"]+)"|`([^`]+)`|'([^']+)')$/u.exec(value)
  const name = (quoted ? quoted.slice(1).find(Boolean)! : value).trim()
  // Spaces are valid in basenames. Sentence punctuation and question forms
  // are not accepted as a file reference without an explicit quoted name.
  const extensions = new RegExp(`\\.${inputExtensions}(?=$|[^A-Za-z0-9_])`, 'giu')
  return filenameOnly.test(name) && !/[<>:"|?*，。！？；、`“”‘’「」『』《》]/u.test(name) && !nonRequest.test(name) &&
    !/^(?:先)?(?:别|不要|不用|取消|不是)/u.test(name) && (quoted || [...name.matchAll(extensions)].length === 1) ? name : undefined
}

function workspaceOriginalAnswer(text: string) {
  return text.trim().replace(/[。！!]+$/u, '').replace(/^(?:(?:要改的(?:文档|文件)?|原件|文件名)\s*(?:是|叫|[：:])|(?:(?:请|帮我)\s*)?(?:修改|编辑|修订|改)|(?:就)?(?:用|是|叫))\s*/u, '')
}

export function assistantWorkspaceNamesLibraryOriginal(text: string) {
  return workspaceLibraryQualifier.test(workspaceOriginalAnswer(text)) && assistantWorkspaceOriginalName(text) !== undefined
}

export function assistantWorkspaceContinuation(text: string): boolean {
  return /^(?:(?:在)?(?:桌面)?工作台(?:上(?:面)?|里(?:面)?)?|(?:还)?没建好(?:的话)?[，,]?\s*我(?:让|请)你(?:来)?建|(?:就|那就)?(?:帮我|你来)(?:新)?建(?:一个|个)?)[。！!]*$/u.test(unquotedOwnerText(text))
}

/** An incidental mention must not fall through to model-generated task creation. */
export function assistantWorkspaceDiscussion(text: string) {
  return (workspaceMention.test(text) || attachmentHandoffMention.test(text)) && !assistantWorkspaceRequest(text)
}

export function assistantAdjacentAttachmentReference(text: string) {
  const owner = unquotedOwnerText(text)
  return /(?:看(?:看|一下)?|读(?:一下)?|阅读|审阅|检查|分析|修改|改(?:一下)?)\s*(?:这个|这份|这篇|刚发的|刚才发的)(?:附件|文件|文档|稿子|文章|论文|网页)?(?=$|[\s，,。！!？?；;：:])/u.test(owner) ||
    /^(?:请|帮我|麻烦你)?\s*(?:看看|看一下|修改|改一下)\s*(?:里面|里头)的(?:内容|文字)/u.test(owner) ||
    /\b(?:look at|read|review|edit|check)\s+this(?=$|[.,!?;\n])/iu.test(owner)
}

const htmlSourceName = /(?<![\w.])(?:html?)(?!\w)|\.html?\b/iu
const htmlSourceReference = /网页|(?:这|该|刚才的)(?:个)?页面|\b(?:webpage|web page)\b/iu
const fileSourceReference = /附件|文件|原件|\b(?:file|attachment)\b/iu
const editAction = /(?:改(?:成|为|到|一下|一版)|改(?=网页|页面|标题|这个|这份|附件|原件)|修改|编辑|修订|更新|调整|替换|换(?:成|为|掉)|更换|移(?:到|至)|设置|删(?:除|掉|去)|去掉|加(?:上|入)|添加|补(?:上|充)|修复|\b(?:edit|change|update|replace|remove|move|add)\b)/iu
const editValue = /(?:改(?:成|为|到)|换(?:成|为)|替换(?:为|成)|更新(?:为|成)|设(?:置|定)(?:为|成)|\b(?:to|with)\b)/iu
const editActionAtStart = new RegExp(`^(?:${editAction.source})`, 'iu')
const editDirective = /^(?:请\s*|麻烦(?:你)?\s*|(?:帮|替|给)我\s*|(?:我想(?:要)?|我要|我需要)\s*|(?:我想请)?你(?:来)?\s*|(?:帮忙|来)\s*)+/u
const editQuestion = /(?:怎么|如何|该不该|能不能|是否|可以不可以)(?:\s*把|\s*将)?|(?:吗|还是[^。！？!?\n]*|好不好|什么[^。！？!?]*|哪(?:个|种|一(?:个|版))[^。！？!?]*|更合适)[。！？!?]*$|^\s*(?:先)?(?:看看|看一下|检查|读|讲|说说|告诉我|提供|列出|建议)/iu
const editWithdrawn = /(?:^|[，,。；;\n])\s*(?:(?:先|暂时|请)\s*)?(?:(?:别|不要|不用|不必|无需|取消|停止)(?:再|去)?\s*(?:修改|编辑|执行|修订|改(?:网页|页面|文件|了|成|为|一下)?)(?!\s*(?:其他|其它|其余|剩余|别的|原件))|(?:算了|先不改)[。！!]?$)/u
const editIntroduction = /^(?:你好|您好|嗨|(?:这是|这里是|附件是|发给你的是).{0,80}|(?:网页|页面|文件|附件|原件)(?:已经|已)?发(?:给你)?了)[！!]?$|^(?:hi|hello)$/iu
const editableElement = /^(?:(?:当前|原来|这个|这份|该)(?:的)?\s*)?(?:(?:网页|页面|附件|文件)(?:的)?\s*)?(?:副?标题|页眉|页脚|样式|颜色|文字|内容|布局|按钮|列表|图片|段落|链接|正文|首行|页头|目录)/u
const unspecifiedEdit = /^(?:(?:把|将)\s*(?:这个|这份|该)?\s*(?:网页|页面|文件|附件|原件)\s*(?:修改|编辑|修订|改(?:一下)?)|(?:修改|编辑|修订|改(?:一下)?)\s*(?:一下)?\s*(?:这个|这份|该)?\s*(?:网页|页面|文件|附件|原件)?)\s*[。！!？?]*$/u

export function isAssistantHtmlFilename(filename: string) {
  return /\.html?$/iu.test(filename)
}

/** Only a current instruction to make an edit can authorize background execution. */
export function assistantPrivateHtmlEditRequest(text: string) {
  const owner = unquotedOwnerText(text, true)
  if (!owner || nonRequest.test(owner) && !politeRequest.test(owner) || withdrawn.test(owner) || editWithdrawn.test(owner)) return undefined
  const [first, ...details] = owner.split(/[，,。；;\n]/u).map(clause => clause.trim())
    .filter(clause => clause && !editIntroduction.test(clause))
  if (!first || nonRequest.test(first) && !politeRequest.test(first)) return undefined
  const command = first.replace(politeRequest, '').trimStart().replace(editDirective, '').replace(/^先\s*/u, '')
  if (editQuestion.test(command) || !editAction.test(command) ||
      (!/^(?:把|将|给|在)/u.test(command) && !editActionAtStart.test(command) && !editableElement.test(command))) return undefined
  if (unspecifiedEdit.test(command) && !details.some(clause => editAction.test(clause) && !editQuestion.test(clause))) return undefined
  const sourceText = owner.slice(0, editValue.exec(owner)?.index ?? owner.length)
  // A filename used as the new title is data, not another original.
  const named = /\.html?(?![\w.])/iu.test(sourceText)
  const target = named || htmlSourceName.test(sourceText) || htmlSourceReference.test(sourceText)
    ? 'html' : fileSourceReference.test(sourceText) ? 'file' : 'unspecified'
  const implicitSource = editableElement.test(command.replace(/^(?:把|将)\s*/u, ''))
  return { target, named, sourceText, implicitSource } as const
}

export function assistantHtmlEditSelection(text: string) {
  const owner = workspaceOriginalAnswer(unquotedOwnerText(text, true).replace(/^就(?=改|修改)/u, ''))
  return /^(?:(?:就)?(?:这|那|刚发的|上面(?:的|这)?)(?:份|个)?(?:原件|文档|文件|附件|网页)?|它)$/u.test(owner)
}

export function assistantHtmlEditCancelled(text: string) {
  return /^(?:(?:先|暂时|请)\s*)?(?:(?:算了|不改了|先不改)|(?:别|不要|不用|不必|无需|取消|停止)(?:再)?\s*(?:改(?:了)?|修改|编辑|这(?:次|项)(?:修改|任务)?|该任务))[。！!]*$/u.test(unquotedOwnerText(text))
}

export function assistantAttachmentDelegation(text: string) {
  const owner = unquotedOwnerText(text)
  if (!owner || (nonRequest.test(owner) && !politeRequest.test(owner)) || withdrawn.test(owner)) return false
  return /(?:持续|长期)\s*(?:负责|跟进|盯|推进|整理|处理|维护)|(?:交给你|委托(?:给)?你|由你|你来).{0,36}(?:负责|跟进|持续|推进|安排|完成|交付|成稿|执行)|(?:建|创建|新建|建立|开|安排|拆成|分成)(?:一个|个|一项|几项)?(?:正式)?(?:工作|待办|协作)?任务|(?:在|去)(?:桌面)?工作台.{0,20}(?:建|做|修改|编辑|处理|执行)|\b(?:delegate|assign|track|manage|follow up on)\b.{0,60}\b(?:task|project|work|this|file)\b|\b(?:create|set up) (?:a |the )?(?:task|project|workspace)\b/iu.test(owner)
}

/** Project authority comes from the current owner message, independent of any model output. */
export function workbenchArtifactRequest(text: string): { format: WorkbenchArtifactFormat | null } | undefined {
  const request = unquotedOwnerText(text)
  if (!request || (nonRequest.test(request) && !politeRequest.test(request)) || withdrawn.test(request)) return undefined

  const formats = new Set<WorkbenchArtifactFormat>()
  let asksForFile = false, unsupportedFormat = false
  for (const part of request.split(/[，,。；;\n]/u)) {
    const clause = part.trim()
    const verb = creation.exec(clause) ?? requestFor.exec(clause)
    if (!verb) continue
    const target = clause.slice(verb.index + verb[0].length).split(/(?:用于|用来|并根据|\b(?:using|from|based on)\b)/iu, 1)[0]!
    const beforeVerb = reverseCreation.test(clause) && /把|将/u.test(clause.slice(0, verb.index)) ? clause.slice(0, verb.index) : ''
    const hasFileNoun = fileNoun.test(target)
    const hasUnsupportedFormat = unsupported.test(target)
    asksForFile ||= hasFileNoun || hasUnsupportedFormat
    unsupportedFormat ||= hasUnsupportedFormat
    for (const [format, pattern] of Object.entries(outputNames) as Array<[WorkbenchArtifactFormat, RegExp]>) {
      // A named file is distinct from a request for its outline, and a source
      // format mentioned before conversion does not select the output format.
      const match = extensionNames[format].exec(target) ?? pattern.exec(target)
      if (pattern.test(beforeVerb) || extensionNames[format].test(beforeVerb) || (match && !nonFileResult.test(target.slice(match.index + match[0].length)))) formats.add(format)
    }
  }
  if (formats.size === 1 && !unsupportedFormat) return { format: [...formats][0]! }
  if (formats.size || asksForFile) return { format: null }
  return undefined
}

const explicitTeamTemplate = /(?:课题组|组里|组内|本组|我们组|团队|实验室)(?:(?:的|里|内|资料库|共享盘|专用|统一|正式|标准|现有|指定|最新版)\s*)*(?:模板|模版|母版)|(?:现有)?组会(?:模板|模版|母版)|\b(?:team|group|lab)(?:['’]s)?\s+(?:(?:approved|standard|official|existing|current|shared)\s+)*(?:template|master)\b|\b(?:template|master)(?:\s+file)?\s+from\s+(?:(?:our|the)\s+)?(?:team|group|lab)\b/iu
const groupMaterialOwner = /课题组|组里|组内|本组|我们组|团队|实验室|\b(?:team|group|lab)\b/iu
const concreteFormatSource = /(?:模板|模版|母版|样稿|范本|底稿|版式(?:文件|规范|标准)|排版(?:文件|规范|标准)|格式(?:文件|规范|标准)|定稿|样例文件)|\b(?:template|master|reference (?:document|draft)|approved (?:draft|version)|style guide|layout file|formatting guide|sample (?:document|file)|final draft)\b/iu
const applySource = /(?:选取|选用|取用|调取|拿|使用|用|采用|套用|沿用|引用|照(?:着|搬)?|参考|参照|依据|根据|基于|按(?:照)?)|\b(?:use|using|follow|apply|following|according to|based on|refer to|reuse|align (?:to|with)|match)\b/iu
const requiredSource = /(?:必须|务必|要求|(?:要|需)(?:要)?用)|\b(?:must|required|mandatory)\b/iu
const noTemplateSource = /(?:不用|无需|不必|不需要|不要|别|不要求|不得|禁止|勿|不采用)\s*(?:使用|用|改用|套用|采用|参考|依据|按|复用)?[^，,。；;\n]{0,20}(?:模板|模版|母版|样稿|范本|底稿|版式|排版|格式|定稿)|\b(?:without|(?:do not|don't|no need to)\s+(?:instead\s+)?(?:use|follow|apply|match))\b/iu
const namedGroupFormat = /((?:课题组|组里|组内|本组|我们组|团队|实验室)(?:的|资料库(?:里|内|中)?的?|指定的)?\s*)[「『“《]([^「『“《」』”》\n]{0,60}?)(模板|模版|母版|样稿|范本|底稿|版式规范|排版规范|格式规范|定稿)[」』”》]/gu

function requestsSource(clause: string, reference: RegExp) {
  const matched = reference.exec(clause)
  if (!matched || noTemplateSource.test(clause.slice(0, matched.index + matched[0].length))) return false
  const before = clause.slice(0, matched.index)
  const directive = before.split(creation).at(-1) ?? ''
  const after = clause.slice(matched.index + matched[0].length)
  return applySource.test(directive) || requiredSource.test(directive) || /^(?:\s*(?:为|作|作为|做)[^。；;]{0,12}(?:底稿|范本|参考|模板)|\s*(?:也|都)?(?:要|需|必须)用)/u.test(after) ||
    (!before.trim() && !after.trim())
}

export function workbenchRequiresGroupTemplate(text: string, route?: {needsGroupTemplate?: boolean; groupTemplateEvidence?: string; evidence?: string}) {
  const instruction = (value: string) => unquotedOwnerText(value.replace(namedGroupFormat, '$1$3'), true)
  const clauses = (value: string) => value.split(/[，,。；;\n]|(?<=[.!?])\s+|(?=(?:而|但|不过)(?:请|要|需|改|用|按|依|参|采)|\bbut\s+(?:instead\s+)?(?:please|use|follow|apply|match)\b)/iu)
  const owner = instruction(text)
  const ownerClauses = clauses(owner)
  if (ownerClauses.some(clause => requestsSource(clause, explicitTeamTemplate))) return true
  const evidence = route?.needsGroupTemplate ? route.groupTemplateEvidence ?? route.evidence : undefined
  if (!evidence || !text.includes(evidence)) return false
  const cited = instruction(evidence)
  if (!cited || !owner.includes(cited)) return false
  // The model can recognize less literal names for existing template material.
  // Its citation still needs to identify a concrete team source in the owner's instruction.
  return clauses(cited).some(clause => {
    const quote = clause.trim()
    return quote && groupMaterialOwner.test(quote) && concreteFormatSource.test(quote) &&
      ownerClauses.some(fullClause => fullClause.includes(quote) && requestsSource(fullClause, concreteFormatSource))
  })
}

export function workbenchRequestedMaterials(text: string): { selectedFiles?: 'one' | 'multiple'; groupTemplate: boolean; namedFiles?: string[]; includesInputPath?: boolean } {
  const request = unquotedOwnerText(text, true).split(/[，,。；;\n]/u).filter(clause => !/^\s*(?:请|先)?\s*(?:不用|无需|不需要|不要|别|without\b)/iu.test(clause)).join(' ')
  const groupTemplate = workbenchRequiresGroupTemplate(text)
  const multiple = /(?:这|那|上述|已选的?)\s*(?:[两二三四五六七八九几]|[2-9]|\d{2,})\s*(?:篇|份|个|项)|(?:这|那|这些|那些|已选的?)\s*(?:几|多)\s*(?:篇|份|个)|(?:这些|那些)(?:论文|资料|文件|文档)|\b(?:these|those|both|selected)\s+(?:papers|documents|files|sources)\b/iu.test(request)
  const referenced = /(?:这|那|上述|已选的?|所选的?|我(?:已)?(?:上传|发过)的?)\s*一?(?:篇|份|个)?\s*(?:论文|稿子|文稿|文件|资料|文档|报告|PDF)|(?:使用|用|按|依据|根据|参考)\s*(?:聊天中的?|我发的)?\s*附件|\b(?:this|that|selected|attached)\s+(?:paper|draft|document|file|source|pdf)\b/iu.test(request)
  const outputVerb = creation.exec(request)
  const prefix = request.slice(0, outputVerb?.index ?? 0)
  const source = [prefix.match(/(?:把|将|使用|参考|依据|根据|基于|沿用|用|按)\s*(.+)$/u)?.[1], request.match(/\b(?:using|from|based on)\s+(.+)$/iu)?.[1]].filter(Boolean).join(' ')
  const matches = [...source.matchAll(namedSource)]
  const namedFiles = [...new Set(matches.map(match => (match[1] ?? match[2])!))]
  const includesInputPath = matches.some(match => /^[\\/]/u.test(match[0]) || /^[a-z]:/iu.test(match[1]??'') || /^:/u.test(match[0]) && /(?:^|[\s"“'])[a-z]$/iu.test(source.slice(0,match.index)))
  return {
    ...(multiple || namedFiles.length > 1 ? { selectedFiles: 'multiple' } : referenced || namedFiles.length ? { selectedFiles: 'one' } : {}),
    groupTemplate,
    ...(namedFiles.length ? { namedFiles } : {}),
    ...(includesInputPath ? { includesInputPath } : {}),
  }
}

export const assistantWorkbenchProjectSystem = PERSONAL_ASSISTANT_PROMPTS.workbench

type DelegationFormat = WorkbenchArtifactFormat | 'html'
const fileType = /(?<![\w.])(?:word|docx|pptx?|powerpoint|xlsx|excel|pdf|latex|tex|html?)(?!\w)|网页|幻灯片|演示文稿|工作簿/iu
const outputAction = /保存|另存|下载|转(?:成|为)|导出|合成|排成|放进|写进|整理(?:到|进)|发(?:我|给我)|(?:给我|交(?:回|给我))\s*(?:一个|一份|一版)?|\b(?:save|download|write|send|turn|export|convert|generate|produce|create|make|deliver)\b/iu
const sendGeneratedFile = /(?:把|将)\s*(?:写好|做好|生成好|生成|制作好|制作)?(?:的)?\s*(\.?docx|word|\.?pptx|ppt|powerpoint|\.?xlsx|excel|\.?pdf|\.?tex|latex)\s*(?:文件|文档|成品)?\s*(?:发给我|发回(?:来|这里)|交给我|交回(?:来|这里))/giu
const sourceReference = /(?:这|那|该|刚(?:才)?(?:发|给|上传)?的|上(?:面|一轮)的?)\s*(?:[这那]?[份个篇张]|两份|两个|几份)?\s*(?:原件|附件|文件|文档|稿子|文章|稿件|网页|表格|论文|材料|资料)|\b(?:this|that|the attached|these)\s+(?:document|draft|file|files|attachment|paper)\b/iu
const priorReference = /上一版|(?:你)?刚才[^，。！？!\n]{0,18}(?:一版|那版|版本|结果|文件)|(?:接着|继续|再|仍用)(?:在)?\s*(?:刚才|上一(?:次|轮)|之前|上次|上面|原来)|(?:上一(?:次|轮)|刚才|上次|前面|之前|上面|以上)(?:那|这|的|发的|写的|生成的|你写的|你刚写的){0,3}\s*(?:一版|份|个|一份|的)?\s*(?:内容|文本|文字|回答|回复|成果|结果|方案|稿件|正文|提纲|总结|报告|文档|文件|版本)|(?:把|将)\s*(?:上面|以上|刚才(?:那份|的)?|前面的|它)(?=\s|存|导|转|排|整理|改|做|写|制作)|\b(?:previous|last|your)\s+(?:answer|reply|version|output|draft|result)\b/iu
const jointWork = /(?:邀请|指派|分派|交给|分别让|安排).{0,24}(?:同事|学生|老师|组员|成员|团队|课题组)|让[^，。！？!\n]{1,24}(?:一起|共同|分别)(?:修改|编辑|审阅|写|整理|准备|完成)|(?:建|拉|创建|发到|发给|同步到|发布到|共享到).{0,12}(?:群聊|工作群|课题组群|团队群|给组里|同事|学生|老师|组员|成员)|\b(?:assign|share|send|publish)\b.{0,24}\b(?:to|with)\b.{0,15}\b(?:team|group|colleagues|students)\b/iu
const onlyAdvice = /^(?:(?:请|先|麻烦(?:你)?|帮我|想请你)\s*)*(?:解释|讨论|说说|讲讲|告诉我|研究|看看|看一下|分析一下|检查一下|建议).{0,22}(?:如何|怎么|是否|能否|能不能)|(?:暂时|先)?\s*(?:只|仅)\s*(?:看看|讨论|给我?(?:建议|意见|思路|提纲))|(?:什么|哪个|哪种|哪一(?:种|版)|是否)\s*(?:格式|合适|比较好)|(?:建议|推荐).{0,24}(?:格式|怎么写|怎么改)/iu
const keepOriginalFormat = /(?:原地|直接在原件上|不要另存|覆盖原件|(?:完整|原样|一模一样)保留.{0,16}(?:原有|原来的|原始|原)?(?:格式|版式|布局|公式|宏|动画)|(?:保留|沿用)(?:原有|原来的?|原始|此前的?)?(?:版式|排版|公式|宏|动画)|(?:版式|排版|公式|宏|动画)(?:照旧|不变|保留|别动)|(?:原有|原始|原来的|所有).{0,10}(?:公式|宏|动画).{0,10}(?:不变|保留)|\b(?:overwrite|in place|preserve (?:all|the original) (?:formatting|macros|animations|formulas))\b)/iu
const overwriteOriginal = /原地|在原件上改|不要另存|覆盖原件|\b(?:overwrite|in place)\b/iu
const editSourceTypes = /\.([\p{L}\d]{1,12})(?=$|[\s，,。；;！!？?」》”’"'])/gu
const unsupportedEditFile = /\.(?:doc|xls|ppt|odt|ods|odp|zip|png|svg|jpe?g|pages|numbers|key|mp4|exe)(?![\w.])/iu
const nameDirective = /(?:文件名(?:称)?(?:用|是|为|叫|[:：])?|命名(?:为|成|叫)?|另存(?:为|成)|保存(?:为|成)|叫做|\b(?:name it|named|save as|filename)\b)\s*/iu
const declinedFile = /(?:^|[，,。；;\n])\s*(?:先|暂时|请)?\s*(?:不需要|不用|不要|不必|无需|别|暂不)\s*(?:做成|交(?:回)?|发|生成|制作|导出|保存)(?:一[个份版])?\s*(?:文件|附件|成品|文档)|\b(?:no (?:file|attachment)|don't (?:send|create|make) (?:a|the) file)\b/iu
const rewrite = /润(?:色|一下)|顺(?:一下|一顺).{0,18}(?:语气|措辞|文风|文字)|把(?:改|修订|编辑)(?:好|过|后的?)的?(?:一?版|文件|文稿).{0,12}(?:发|交|传)|改(?:短|长|顺|一下|成|为)|重(?:排|写)|精简|四舍五入|优化.{0,12}(?:措辞|段落|结构|用词)|补(?:一|两|上|充)|删(?:去|掉|除)|\b(?:revise|polish|rewrite|shorten|reformat|remove|correct)\b|\bmake\b.{0,40}\bshorter\b/iu
const editingInput = /(?:附件|原件|文档|文件|稿件|会议纪要|幻灯片|表格|[一二三四五六七八九十\d]页|网页|页面|改完(?:发|传|交)|(?:还|需)得改)/iu
const conversationalQuestion = /(?:怎么|如何|有没有|是否|哪种|能不能|可以不可以).{0,14}(?:比较好|更好|适合|推荐|实现|操作)|(?:你觉得|你怎么看|我就问问|我先问一下)|\b(?:how|would .* work|what if|do you support|just asking)\b/iu
const discussionOnly = /^(?:(?:请|先|帮我|麻烦(?:你)?|请你)\s*)*(?:读(?:一下|读)?|阅读|看看|看一下|解释|说说|告诉我|讨论|核对|概括|比较|总结).{0,30}(?:附件|文档|文件|这段话|要点|含义|做法)/iu

export function usesFileCollaborationPath(text: string) {
  return jointWork.test(unquotedOwnerText(text, true))
}

export function permitsFileDelegationProposal(text: string, evidence: string, hasSelectedOriginal = false) {
  const owner = unquotedOwnerText(text, true).trim()
  const current = text.replace(/^\s*>[^\n]*$/gmu, '').trim()
  if (!owner || (evidence.trim() !== owner && evidence.trim() !== current) || withdrawn.test(owner) || editWithdrawn.test(owner) ||
      declinedFile.test(owner) || jointWork.test(owner) || onlyAdvice.test(owner) || conversationalQuestion.test(owner)) return false
  if (discussionOnly.test(owner) && !outputAction.test(owner) && !creation.test(owner)) return false
  if (assistantWorkspaceRequest(text) || assistantWorkspaceDiscussion(text)) return false
  if (nonRequest.test(owner) && !politeRequest.test(owner)) return false
  // The model may recognize intent beyond the deterministic fast path. It
  // cannot turn a discussion, a bare filename or a quotation into authority.
  const fileEvidence = hasSelectedOriginal || fileType.test(owner) || fileNoun.test(owner) || priorReference.test(owner) ||
    /下载|另存|出一版|交回|成品|\b(?:download|export|saved copy|edited copy|deliverable|printable)\b/iu.test(owner)
  return fileEvidence && !/^\s*(?:[^\s，。？！!?]+\.[a-z]{1,8}|好(?:的)?|可以|行|是|嗯|继续|同意)[。！!]*$/iu.test(owner) &&
    !/[？?]\s*$/u.test(owner) && /(?:请|麻烦|帮我|给我|发我|把|将|希望|需要|想要|想拿|交回|成品|做|改|写|整理|制作|处理|送|导出|下载)|\b(?:please|help|need|want|send|could|must|should|would be|provide|prepare|return|finish|complete|run sheet|work on|put together|deliver|produce|draft|build|generate|edit|revise)\b/iu.test(owner)
}

export function delegationFormatName(text: string): DelegationFormat | undefined {
  const unquoted = text.trim().replace(/^[\s“「《"'`]+|[\s”」》"'`。！!]+$/gu, '')
  const name = unquoted.replace(/^\./u, '')
  if (/^(?:html?|网页|网页文件)$/iu.test(name)) return 'html'
  return (Object.entries(outputNames) as Array<[WorkbenchArtifactFormat, RegExp]>)
    .find(([, pattern]) => new RegExp(`^(?:${pattern.source})(?:文件|文档|格式)?$`, 'iu').test(name))?.[0]
}

const pdfPageNumber = '[0-9零〇一二两三四五六七八九十百]+'
const pdfPageRange = '[-–—~～至到]'
const chinesePdfPages = new RegExp(`(?:第\\s*)?${pdfPageNumber}(?:\\s*页?\\s*(?:${pdfPageRange}|[、,和及])\\s*(?:第\\s*)?${pdfPageNumber})*\\s*页`, 'gu')
const englishPdfPages = /\b(?:pages?|pp?\.)\s*\d+(?:\s*(?:[-–—~]|to\b|through\b|,|\band\b)\s*(?:pages?\s+)?\d+)*/giu

function pdfPageValue(value: string) {
  if (/^\d+$/u.test(value)) return Number(value)
  const digits: Record<string, number> = { 零:0, 〇:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 }
  if (!/^(?:(?:[一二两])?百(?:零?[一二两三四五六七八九])?|[一二两三四五六七八九])?(?:十[一二两三四五六七八九]?)?$/u.test(value)) return NaN
  let total = 0, last = 0
  for (const character of value) {
    if (character === '十' || character === '百') {
      total += (last || 1) * (character === '十' ? 10 : 100)
      last = 0
    } else last = digits[character] ?? 0
  }
  return total + last
}

/** Whole input is allowed only in the absence of an input-page constraint. */
export function delegationPdfPages(instructions: string, selected: number[] = []): number[] | null {
  const normalized = instructions.normalize('NFKC').replace(/[“「"](第\s*[^”」"\r\n]{1,24}页)[”」"]/gu, '$1')
  const text = unquotedOwnerText(normalized)
  const inputDirection = /(?:限定|读|看|用|引用|分析|截取|提取|抽取|根据|依据|参照|参考|从|PDF\s*(?:的|中))[^，。；;\n]{0,15}$/iu
  const outputLength = /(?:撰写|起草|写|做成|整理成|生成|排成|输出(?:为|成)?|制作)(?:一份|一个)?\s*$/u
  const unresolved = /(?:第\s*[^\s，。；;\n]{1,18}\s*页|(?:最前|最后|靠前|靠后|倒数|开头|结尾|前|后|开篇|末|尾|首页|封面)[^，。；;\n]{0,8}(?:页|几)|(?:奇数|偶数|单数|双数|摘要|目录|正文|附录|扫描|插图|空白)页|页码(?:范围)?|\b(?:pages?|pp?\.|pgs?\.)\s*(?:\d|first|last|about|from|selected)|\b(?:first|last|next|previous|remaining|following|selected)\s+(?:\d+\s+)?pages?\b|\b(?:read|use|review|extract)\s+(?:only\s+)?\d+\s+pages?\b|\b\d+(?:st|nd|rd|th)\s+page\b)/iu
  const excluded = /(?:排除|跳过|略过|除(?:了|去)|不(?:读|用|要读|要用|含|包括)|别(?:读|看|用)|\b(?:except|exclude|omit|skip|not)\b)[^，。；;\n]{0,16}(?:第[^页\r\n]*页|[0-9零〇一二两三四五六七八九十百]+\s*页|\bpages?\b)/iu
  if (excluded.test(text) || /(?:页|\b\d+)\s*(?:或(?:者)?|\bor\b)\s*(?:第|pages?\s+|\d)/iu.test(text)) return null
  const pages = new Set<number>()
  const matches: { start: number; end: number }[] = []
  for (const [regexp, english] of [[chinesePdfPages, false], [englishPdfPages, true]] as const) {
    for (const match of text.matchAll(regexp)) {
      const prefix = text.slice(Math.max(0, match.index - 25), match.index)
      const unmarked = !english && !match[0].startsWith('第')
      if (unmarked && (!inputDirection.test(prefix) || outputLength.test(prefix))) continue
      if (!english && /(?:最[前后]|倒数(?:第)?|最末|前|后)\s*$/u.test(prefix)) return null
      const suffix = text.slice(match.index + match[0].length)
      if (/^\s*(?:以[前后上下外]|之[前后]|开始|起(?=\s*(?:$|[。！，,；;]|读|看|到|至|往后))|为止|onwards?\b|and\s+(?:above|below|later|earlier)\b)/iu.test(suffix)) return null
      const ids = [...match[0].matchAll(new RegExp(english ? '\\d+' : pdfPageNumber, 'gu'))]
      if (unmarked && ids.length === 1) return null
      let previous: number | undefined, previousEnd = 0
      for (const segment of ids) {
        const page = pdfPageValue(segment[0])
        if (!Number.isInteger(page) || page < 1 || page > 200) return null
        const separator = match[0].slice(previousEnd, segment.index)
        if (previous !== undefined && /[-–—~～至到]|\b(?:to|through)\b/iu.test(separator)) {
          if (page < previous) return null
          for (let index = previous + 1; index < page; index++) pages.add(index)
        }
        pages.add(page)
        previous = page
        previousEnd = segment.index + segment[0].length
      }
      matches.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  const remaining = matches.sort((a,b)=>b.start-a.start).reduce((value,match)=>value.slice(0,match.start)+' '+value.slice(match.end),text)
  if (unresolved.test(remaining) || /(?:至|到|[-–—~～]|\b(?:to|through)\b)\s*(?:最后|末尾|结尾|下一页|下页|the end|last(?: page)?)/iu.test(remaining)) return null
  if (selected.some(page => !Number.isInteger(page) || page < 1 || page > 200) || selected.length && [...pages].some(page => !selected.includes(page))) return null
  return pages.size ? [...pages] : [...new Set(selected)]
}

export function delegationOutputFilename(text: string, format: DelegationFormat) {
  const extension = format === 'html' ? 'html?' : format
  const aName = new RegExp(`^(?:[“「《"\x60]([^“”「」《》"\x60<>:/\\\\|?*\x00-\x1f]{1,174}\\.${extension})[”」》"\x60]|([^\\s，。！？；、<>:"/\\\\|?*]{1,174}\\.${extension}))(?![\\w.])`, 'iu')
  const at = nameDirective.exec(text)
  const tail = at ? text.slice(at.index + at[0].length).trimStart() : ''
  const value = tail ? aName.exec(tail) : undefined
  const filename = value?.[1] ?? value?.[2]
  if (!filename) return /(?:文件名|命名|叫做|\bname(?: it|d)|filename\b)/iu.test(at?.[0] ?? '') && /\.[a-z\d]{1,12}/iu.test(tail) ? null : undefined
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\.|^[. ]|[. ]$/iu.test(filename)) return null
  return filename
}

/** Detect what the current owner is asking for; references only resolve its inputs. */
export function personalFileDelegationRequest(text: string) {
  const owner = unquotedOwnerText(text, true)
  if (!owner || withdrawn.test(owner) || editWithdrawn.test(owner) || declinedFile.test(owner) || jointWork.test(owner) || onlyAdvice.test(owner) || conversationalQuestion.test(owner) ||
    nonRequest.test(owner) && !politeRequest.test(owner) && !/^(?:(?:能否|能不能|可以)\s*(?:把|将)|(?:can|could)\s+you\s+(?:save|write|generate|create|edit|revise|export|turn|convert|send)\b)/iu.test(owner)) return undefined
  const prior = priorReference.test(owner)
  const edit = assistantPrivateHtmlEditRequest(text) ?? (rewrite.test(owner) && (prior || sourceReference.test(owner) || editingInput.test(owner) || fileType.test(owner))
    ? { target: (htmlSourceReference.test(owner) ? 'html' : 'file') as 'html' | 'file', named: false, sourceText: owner.split(nameDirective,1)[0]!,
      implicitSource: !sourceReference.test(owner) } : undefined)
  const material = workbenchRequestedMaterials(text)
  let format: DelegationFormat | null | undefined = workbenchArtifactRequest(text)?.format
  const name = nameDirective.exec(owner)
  const beforeName = name ? owner.slice(0, name.index) : owner
  if (format === undefined && creation.test(beforeName)) {
    const requested = new Set([...beforeName.matchAll(sendGeneratedFile)].map(match => delegationFormatName(match[1]!)))
    if (requested.size) format = requested.size === 1 ? [...requested][0] : null
  }
  const outputPart = /(?:转(?:成|为)|导出(?:为|成)?|convert\s+.+?\s+(?:to|as)\s+)/iu.exec(beforeName) ?? outputAction.exec(beforeName)
  const namedFormats = name ? [...owner.slice(name.index).matchAll(editSourceTypes)].map(match => delegationFormatName(match[1]!)) : []
  // An output filename can disambiguate "做成文件". A named original appears
  // before the output command and does not select a different output format.
  if (!format && namedFormats.length === 1 && namedFormats[0] && (outputPart || edit || creation.test(beforeName))) format = namedFormats[0]
  if (!format && outputPart) {
    const tail = beforeName.slice(outputPart.index + outputPart[0].length)
    const hit = fileType.exec(tail)
    const outputs = new Set([...tail.matchAll(new RegExp(fileType.source, 'giu'))].map(match => delegationFormatName(match[0]!)))
    if (hit && outputs.size === 1 && !unsupported.test(tail) && !nonFileResult.test(tail.slice(hit.index + hit[0].length))) format = delegationFormatName(hit[0]!)
    else if (outputs.size > 1) format = null
    else if (fileNoun.test(tail) && !/文件(?:怎么|如何)|(?:发给我|给我)的话/u.test(owner)) format = null
  }
  if (format === undefined && edit && !prior) {
    const editFormat = fileType.exec(beforeName)
    if (editFormat) format = delegationFormatName(editFormat[0]!)
  }
  const fileReference = sourceReference.test(owner) || /(?:发|上传|附)(?:来|上)?的|(?:按|用|根据|以|参考)(?:聊天里的|我发的)?附件/u.test(owner)
  const conversion = !!outputPart && /转(?:成|为)|convert/iu.test(outputPart[0]) && fileType.test(beforeName.slice(0, outputPart.index))
  const needsInput = !!edit || fileReference || prior || conversion || material.groupTemplate || !!material.selectedFiles
  if (!format && format !== null && !edit) return undefined
  const editSource = edit?.sourceText ?? ''
  const matchingName = /\.([\p{L}\d]{1,12})(?:[”」》"']|\s|[的里中]|$)/u.exec(editSource)
  const priorText = prior && /(?:内容|回答|回复|正文|文字|文本|提纲|总结|\banswer\b|\breply\b)/iu.test(owner)
  const shortOutput = /^(?:(?:请|帮我|然后|再|那就)\s*)*(?:做成|弄成|转成|另存(?:为)?|就用|用|发我|给我|做)\s*/u
  const followonFormat = !!format && owner.length <= 32 && shortOutput.test(owner) &&
    !!delegationFormatName(owner.replace(shortOutput, '').replace(/(?:吧|就好)[。！!]*$/u, ''))
  const competingFormats = format === null && new Set([...beforeName.matchAll(new RegExp(fileType.source, 'giu'))].map(match => delegationFormatName(match[0]!))).size > 1
  return { format, edit, prior, priorText, followonFormat, competingFormats, needsInput, material, unsupportedInput: !!edit && unsupportedEditFile.test(editSource),
    unsupportedOutput: format === null && (unsupported.test(owner) || /(?:输出|导出|做成|生成).{0,15}(?:视频|音频|图片|压缩包|可执行文件)/u.test(owner)),
    preserveOriginal: !!edit && keepOriginalFormat.test(owner), overwriteOriginal: !!edit && overwriteOriginal.test(owner),
    namedSource: matchingName ? editSource : undefined }
}
