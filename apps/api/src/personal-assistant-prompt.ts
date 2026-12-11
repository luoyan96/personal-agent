import { PLATFORM_WORK_RULE } from '@research-agent-platform/contracts'
import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'

export type PromptLayerId = 'platform' | 'contract' | 'mode' | 'persona'

type ManifestLayer = {
  id: string
  source?: string
  path?: string
  fallback?: string
  required?: boolean
  maxBytes?: number
}

export type PromptManifest = {
  id: string
  version: number
  modes: string[]
  layers: ManifestLayer[]
  systemMaxBytes: number
  rules?: string[]
}

export type PromptBundle = {
  manifest: PromptManifest
  contract: string
  mode: string
  persona: string
}

export type PromptReceipt = {
  id: string
  version: number
  mode: string
  personaSource: 'profile' | 'default'
  layerBytes: Record<PromptLayerId, number>
  systemBytes: number
}

export type AssembledPrompt = {
  system: string
  prompt: string
  receipt: PromptReceipt
}

export type AssembleInput = {
  bundle: PromptBundle
  data: Record<string, unknown>
  persona?: string
  platform?: string
}

export class PromptBudgetError extends Error {
  constructor(readonly layer: string, readonly bytes: number, readonly limit: number) {
    super(`Prompt layer ${layer} is ${bytes} bytes; limit ${limit}`)
    this.name = 'PromptBudgetError'
  }
}

export const personalAssistantPromptBundle: PromptBundle = PERSONAL_ASSISTANT_PROMPTS

/** Markdown is the editable source; the model receives plain text. */
export function compilePromptText(source: string): string {
  return source
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function assemblePersonalAssistant({ bundle, data, persona, platform }: AssembleInput): AssembledPrompt {
  const owner = bundle.manifest.modes.includes('owner')
  if (!owner) throw new Error('MISSING_OWNER_MODE')
  const personaText = compilePromptText(persona?.trim() ? persona : bundle.persona)
  const layers: { id: PromptLayerId; text: string }[] = [
    { id: 'platform', text: compilePromptText(platform ?? PLATFORM_WORK_RULE.content) },
    { id: 'contract', text: bundle.contract },
    { id: 'mode', text: bundle.mode },
    { id: 'persona', text: personaText },
  ]
  const layerBytes = {} as Record<PromptLayerId, number>
  for (const item of layers) {
    const bytes = Buffer.byteLength(item.text, 'utf8')
    layerBytes[item.id] = bytes
    const limit = bundle.manifest.layers.find(layer => layer.id === item.id)?.maxBytes
    if (limit !== undefined && bytes > limit) throw new PromptBudgetError(item.id, bytes, limit)
  }
  const system = layers.map(item => item.text).join('\n\n')
  const systemBytes = Buffer.byteLength(system, 'utf8')
  if (systemBytes > bundle.manifest.systemMaxBytes) {
    throw new PromptBudgetError('system', systemBytes, bundle.manifest.systemMaxBytes)
  }
  return {
    system,
    prompt: JSON.stringify(data),
    receipt: {
      id: bundle.manifest.id,
      version: bundle.manifest.version,
      mode: 'owner',
      personaSource: persona?.trim() ? 'profile' : 'default',
      layerBytes,
      systemBytes,
    },
  }
}
