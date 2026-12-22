import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import type { AssistantPagePromptContext } from '@research-agent-platform/contracts'
import type { ChatService } from './chat.js'
import { publishedAssistantRecommendation } from './assistant-literature.js'
import { pageNumbersFromQuestion } from './agent-files.js'
import { ResearchLibraryService } from './research-library.js'
import { personalWork } from './workspace.js'
import { fail } from './errors.js'

export const assistantPageSystem = PERSONAL_ASSISTANT_PROMPTS.pageRead
export const assistantPageProjectSystem = PERSONAL_ASSISTANT_PROMPTS.pageProject

type Reference = NonNullable<AssistantPagePromptContext['reference']>
type Evidence = AssistantPagePromptContext['evidence'][number]

function resolve(s: ChatService, reference: Reference) {
  const { kind, id, version } = reference
  const library = new ResearchLibraryService(s.db, s.c.actor)
  if (kind === 'research_file') {
    const { metadata } = library.pageSource(id, version!)
    return { kind, metadata, library }
  }
  if (kind === 'research_collection') {
    const collection = library.collection(id)
    s.c.checkVersion(Number(collection.version), version!)
    return { kind, collection, library }
  }
  if (kind === 'arxiv') {
    const paper = publishedAssistantRecommendation(s.db, s.c.actor, id)
    if (!paper) fail('NOT_FOUND')
    return { kind, paper }
  }
  const task = kind === 'personal_task' ? personalWork(s, id) : s.c.task(id)
  s.c.checkVersion(task.version, version!)
  return { kind, task }
}

export function validateAssistantPageReference(s: ChatService, context: AssistantPagePromptContext) {
  if (context.reference) resolve(s, context.reference)
}

export function assistantPageProjectTask(s: ChatService, context: AssistantPagePromptContext | undefined) {
  const reference = context?.reference
  if (reference?.kind !== 'personal_task' && reference?.kind !== 'research_task') return undefined
  const source = resolve(s, reference)
  if (!('task' in source) || !source.task || source.task.status === 'cancelled' || ('summaryOnly' in source.task && source.task.summaryOnly)) return undefined
  const { id, title, status } = source.task
  return { id, title, status }
}

export function assistantPageEvidence(s: ChatService, context: AssistantPagePromptContext, question: string): Evidence[] {
  if (!context.reference) return context.evidence
  const { id, version } = context.reference
  const source = resolve(s, context.reference)
  const item = (label: string, lines: Array<string | undefined>, citation?: string) =>
    ({ label: label.slice(0, 200), text: lines.filter(Boolean).join('\n').slice(0, 1800), citation })
  let evidence: Evidence[]
  if (source.kind === 'research_file') {
    const requestedPages = pageNumbersFromQuestion(question)
    const { metadata, excerpts } = source.library.pageSourceText(id, version!, question, requestedPages)
    const label = metadata.metadata.title || metadata.filename
    evidence = [
      item(label, [`共享原件 v${version} · ${metadata.filename}`, metadata.metadata.authors.join('、'),
        metadata.metadata.doi ? `DOI ${metadata.metadata.doi}` : undefined, metadata.metadata.note,
        !excerpts.length ? (requestedPages.length ? '指定页没有可用的提取正文。' : '当前版本没有可用于回答的提取正文。') : '正文仅提供以下提取片段。']),
      ...excerpts.map(excerpt =>
        item(label, [excerpt.text], `共享原件 ${id} · v${version} · 第 ${excerpt.pageNumber} 页 · 字符 ${excerpt.start}–${excerpt.end}`)),
    ]
  } else if (source.kind === 'research_collection') {
    const matches = source.library.pageCollectionText(id, question)
    evidence = [
      item(String(source.collection.name), [String(source.collection.description || ''), matches.length ? '找到以下正文片段。' : '本次没有找到匹配的提取正文。']),
      ...matches.map(({ filename, text, citation }) => item(filename, [text],
        `共享原件 ${citation.sourceId} · v${citation.version} · 第 ${citation.pageNumber} 页 · 字符 ${citation.start}–${citation.end}`)),
    ]
  } else if (source.kind === 'arxiv') {
    const { paper } = source
    evidence = [item(paper.title, [paper.authors.join('、'), paper.summary, '以上为推荐题录与摘要。'], `arXiv:${paper.id}`)]
  } else {
    const { task } = source
    evidence = [item(task.title, [`任务 ${id} · v${version}`, 'status' in task ? task.status : undefined,
      'goal' in task ? task.goal || undefined : undefined, 'summary' in task && typeof task.summary === 'string' ? task.summary : undefined])]
  }
  return [...evidence, ...context.evidence]
}
