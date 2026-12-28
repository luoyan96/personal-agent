import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'
import { z } from 'zod'
import type { ModelRoute } from './model-route.js'
import { OwnerReadRequest, ownerReadCatalog } from './owner-chat-reads.js'

// Derive the per-operation allowed properties, required fields and limits from
// the same validator used by the server. The tool has one object as its input.
const schema = z.toJSONSchema(OwnerReadRequest, { target: 'draft-7' })
const { $schema: _dialect, ...requestSchema } = schema
export const ownerReadSchema = { type: 'object', ...requestSchema }

const taskAnswer = PERSONAL_ASSISTANT_PROMPTS.taskReadAnswer

const answerGuidance = [PERSONAL_ASSISTANT_PROMPTS.readAnswer, taskAnswer].join('\n')

const common = [PERSONAL_ASSISTANT_PROMPTS.readProtocol, answerGuidance, PERSONAL_ASSISTANT_PROMPTS.readEvidence].join('\n')

const native = [PERSONAL_ASSISTANT_PROMPTS.readNative, ownerReadCatalog].join('\n')

const fallback = [PERSONAL_ASSISTANT_PROMPTS.readFallback, ownerReadCatalog].join('\n')

const final = [PERSONAL_ASSISTANT_PROMPTS.readFinal, answerGuidance, PERSONAL_ASSISTANT_PROMPTS.readFinalEvidence].join('\n')
const directoryFinal = [
  'If the current request asks about a member’s skills or suitability for an activity, a roster cannot answer it. Read the published descriptions first. Return only {"kind":"read","request":{"kind":"read_lab_directory","view":"capabilities","query":"<activity or skill>"}}. For names or counts alone, answer from the roster. No other read or action is permitted.',
  answerGuidance, PERSONAL_ASSISTANT_PROMPTS.readFinalEvidence,
].join('\n')

export function usesNativeOwnerRead(input: ModelRoute) {
  return !input.provider || input.provider === 'deepseek' || input.nativeTools === true
}

export function ownerReadProtocol(input: ModelRoute, forceAnswer = false, allowDirectoryUpgrade = false) {
  if (forceAnswer) return allowDirectoryUpgrade ? directoryFinal : final
  return common + '\n' + (usesNativeOwnerRead(input) ? native : fallback)
}

// The provider receives a function declaration in addition to both messages.
// Count its parameter JSON and reserve bytes for the tool name, description
// and provider framing as part of the same conservative input bound.
export const ownerReadSchemaOverhead = Buffer.byteLength(JSON.stringify(ownerReadSchema), 'utf8') + 256

export function ownerReadProtocolOverhead(initial: ModelRoute = {}) {
  return Buffer.byteLength('\n' + ownerReadProtocol(initial), 'utf8') + (usesNativeOwnerRead(initial) ? ownerReadSchemaOverhead : 0)
}

export const ownerReadCorrections = {
  invalid_output: PERSONAL_ASSISTANT_PROMPTS.readCorrectionInvalidOutput,
  missing_task_read: PERSONAL_ASSISTANT_PROMPTS.readCorrectionMissingTaskRead,
  repeated_read: PERSONAL_ASSISTANT_PROMPTS.readCorrectionRepeatedRead,
  specific_task_scope: PERSONAL_ASSISTANT_PROMPTS.readCorrectionSpecificTaskScope,
}
