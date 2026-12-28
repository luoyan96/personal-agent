import type { ModelInput } from '@research-agent-platform/harness-runtime'

export type ModelRoute = Pick<ModelInput, 'provider' | 'baseUrl' | 'nativeTools' | 'streaming'>

export function modelRoute({ provider, baseUrl, nativeTools, streaming }: ModelRoute): ModelRoute {
  return { provider, ...(provider === 'custom' ? { baseUrl } : {}), ...(nativeTools === true ? { nativeTools } : {}), ...(streaming === false ? { streaming } : {}) }
}

export function directModelReasoning(provider: ModelInput['provider']): Pick<ModelInput, 'reasoningEffort'> {
  return !provider || provider === 'deepseek' ? { reasoningEffort: 'off' } : {}
}
