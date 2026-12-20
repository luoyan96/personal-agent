import type { AgentTurn, ResponseFor } from '@research-agent-platform/contracts'

/** Older strict clients can still read assistant messages and turn status. */
export function teamTreeReceiptProjection(name: string, value: unknown, supported: boolean): unknown {
  if (supported) return value
  const legacyTurn = (turn: AgentTurn | null) => {
    if (turn?.assistantReceipt?.kind !== 'team_tree') return turn
    const { assistantReceipt: _preview, ...rest } = turn
    return rest
  }
  if (name === 'chatTurn' || name === 'cancelChatTurn' || name === 'retryChatTurn') {
    const response = value as ResponseFor<'chatTurn'>
    return { ...response, data: legacyTurn(response.data) }
  }
  if (name === 'agentChatMessage' || name === 'agentFileMessage' || name === 'sendChatMessage') {
    const response = value as ResponseFor<'sendChatMessage'>
    return { ...response, data: { ...response.data, turn: legacyTurn(response.data.turn),
      ...(response.data.turns && { turns: response.data.turns.map(legacyTurn) }) } }
  }
  if (name === 'chatTranscriptSync') {
    const response = value as ResponseFor<'chatTranscriptSync'>
    return { ...response, data: { ...response.data, changes: response.data.changes.map(change => ({
      ...change, turns: change.turns.map(legacyTurn),
    })) } }
  }
  return value
}
