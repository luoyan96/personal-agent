import type { AgentTurnProgress, ChatMessage, ResponseFor } from '@research-agent-platform/contracts'

const legacyLimit = 8000
const upgradeNotice = '\n\n（此回复较长，升级客户端后可查看完整内容。）'

function legacyDisplayText(text: string): string {
  if (text.length <= legacyLimit) return text
  // The legacy validator counts UTF-16 code units. Avoid splitting a Unicode
  // surrogate pair at the boundary of the shortened display.
  const prefix = text.slice(0, legacyLimit - upgradeNotice.length).replace(/[\uD800-\uDBFF]$/, '')
  return prefix + upgradeNotice
}

export function legacyDisplayMessage(message: ChatMessage): ChatMessage {
  if (message.origin !== 'model' || !message.text || message.text.length <= legacyLimit) return message
  return { ...message, text: legacyDisplayText(message.text) }
}

export function legacyDisplayProgress(progress: AgentTurnProgress): AgentTurnProgress {
  if (progress.text.length <= legacyLimit) return progress
  return { ...progress, text: legacyDisplayText(progress.text) }
}

// Keep the capability at the transport boundary and leave persisted messages,
// idempotency records and live cursors intact. Transcript revisions are computed
// from the compatible display in syncTranscript so upgrading refreshes the cache.
export function chatTextProjection(name: string, value: unknown, longTextSupported: boolean): unknown {
  if (longTextSupported) return value
  if (name === 'chatMessages') {
    const response = value as ResponseFor<'chatMessages'>
    return { ...response, data: response.data.map(legacyDisplayMessage) }
  }
  if (name === 'chatMessageDetails' || name === 'withdrawChatMessage') {
    const response = value as ResponseFor<'chatMessageDetails'>
    return { ...response, data: { ...response.data, message: legacyDisplayMessage(response.data.message) } }
  }
  if (name === 'agentChatMessage' || name === 'agentFileMessage' || name === 'sendChatMessage') {
    const response = value as ResponseFor<'sendChatMessage'>
    return { ...response, data: { ...response.data, message: legacyDisplayMessage(response.data.message) } }
  }
  return value
}
