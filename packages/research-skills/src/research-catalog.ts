import { catalog, documentLoaders, source } from './research-catalog-data.js'

export interface ResearchCatalogModule {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly references: readonly string[]
}

export interface ResearchCatalogSkill {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly modules: readonly ResearchCatalogModule[]
}

export interface ResearchCatalogGroup {
  readonly id: string
  readonly title: string
  readonly skills: readonly ResearchCatalogSkill[]
}

export interface ResearchSelection {
  readonly groupId: string
  readonly skillId: string
  readonly moduleId?: string
}

export interface ResearchDocument {
  readonly kind: 'skill' | 'module' | 'reference'
  readonly path: string
  readonly content: string
}

export interface ResearchSelectionContents {
  readonly selection: ResearchSelection
  readonly documents: readonly ResearchDocument[]
  readonly truncated: boolean
}

export interface ResearchSelectionOptions {
  readonly includeReferences?: boolean
  readonly maxCharacters?: number
}

export const researchCatalog: readonly ResearchCatalogGroup[] = catalog
export const researchCatalogSource: { readonly repository: string; readonly revision: string } = source
export const researchSelectionCharacterLimit = 16_000

const selections = new Map<string, ResearchSelection>()
for (const group of researchCatalog) {
  for (const skill of group.skills) {
    selections.set(skill.id, { groupId: group.id, skillId: skill.id })
    for (const module of skill.modules) {
      selections.set(module.id, { groupId: group.id, skillId: skill.id, moduleId: module.id })
    }
  }
}

/** Exact ID lookup. Historic workflow names are retained as module IDs. */
export function resolveResearchSelection(id: string): ResearchSelection | undefined {
  const selection = selections.get(id)
  return selection && { ...selection }
}

/** Load the selected body and, when requested, only its declared references. */
export async function loadResearchSelection(
  id: string,
  options: ResearchSelectionOptions = {},
): Promise<ResearchSelectionContents | undefined> {
  const selection = resolveResearchSelection(id)
  if (!selection) return undefined

  const loader = documentLoaders.get(id)
  if (!loader) throw new Error(`Missing packaged research document: ${id}`)
  const requested = options.maxCharacters
  const budget = Number.isFinite(requested) && requested !== undefined
    ? Math.min(researchSelectionCharacterLimit, Math.max(0, Math.floor(requested)))
    : 12_000
  if (!budget) return { selection, documents: [], truncated: true }

  const body = await loader.body()
  const shouldLoadReferences = options.includeReferences && loader.references
  const complete = body.content.length < budget || (body.content.length === budget && !shouldLoadReferences)
  if (!complete) {
    return { selection, documents: [{ ...body, content: truncate(body.content, budget) }], truncated: true }
  }

  const documents = [{ ...body }]
  let remaining = budget - body.content.length
  if (shouldLoadReferences) {
    for (const reference of await shouldLoadReferences()) {
      if (!remaining) return { selection, documents, truncated: true }
      const content = truncate(reference.content, remaining)
      documents.push({ ...reference, content })
      if (content.length < reference.content.length) return { selection, documents, truncated: true }
      remaining -= content.length
    }
  }
  return { selection, documents, truncated: false }
}

function truncate(content: string, length: number): string {
  if (content.length <= length) return content
  const text = content.slice(0, length)
  // Keep Unicode surrogate pairs intact at the budget boundary.
  return text.replace(/[\uD800-\uDBFF]$/, '')
}
