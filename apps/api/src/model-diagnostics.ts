import type { ModelResult } from './execution-worker.js'

const failureCodes = new Set([
  'ABORTED', 'ACCOUNT_QUOTA', 'AUTH', 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE',
  'EXTERNAL_AUTH_FAILED', 'EXTERNAL_ENDPOINT_UNSAFE', 'EXTERNAL_RESPONSE_INVALID', 'EXTERNAL_SERVICE_FAILED', 'EXTERNAL_TIMEOUT',
  'HARNESS_ERROR', 'HARNESS_PROCESS_FAILED', 'HARNESS_START_FAILED', 'INTERRUPTED', 'INVALID_CREDENTIAL',
  'INVALID_REPLAY_STATE', 'INVALID_REQUEST', 'INVALID_RESPONSE', 'MALFORMED_RESPONSE', 'MISSING_CREDENTIAL', 'MODEL_FAILED',
  'MODEL_ENDPOINT_UNSAFE', 'MODEL_REDIRECT_BLOCKED', 'NO_ADAPTER', 'OUTPUT_LIMIT', 'PROVIDER_HTTP_ERROR', 'PROVIDER_PROTOCOL_ERROR', 'PROVIDER_UNAVAILABLE',
  'QUOTA', 'RATE_LIMIT', 'REQUEST_EXTENSION', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT',
  'UNKNOWN', 'UNKNOWN_MODEL', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_REASONING_EFFORT', 'UNSUPPORTED_REQUEST', 'USAGE_UNCERTAIN',
])
const finishReasons = new Set(['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'])

// Provider error details and arbitrary codes can contain private data. Preserve
// only fixed runtime codes and bounded HTTP status codes in worker metadata.
export function modelTerminalDiagnostic(result: Pick<ModelResult, 'failure' | 'finishReason'>) {
  const { failure, finishReason } = result
  return {
    ...(failure ? { failure: failureCodes.has(failure) || /^HTTP_[45]\d\d$/.test(failure) ? failure : 'UNKNOWN_MODEL_ERROR' } : {}),
    ...(finishReason && finishReasons.has(finishReason) ? { finishReason } : {}),
  }
}
