import type { ResearchCatalogGroup, ResearchDocument } from './research-catalog.js'

// Runtime assets are generated from agents/skills by copy-skills.mjs.
export const catalog: readonly ResearchCatalogGroup[]
export const source: { readonly repository: string; readonly revision: string }
export const documentLoaders: ReadonlyMap<string, {
  readonly body: () => Promise<ResearchDocument>
  readonly references?: () => Promise<readonly ResearchDocument[]>
}>
