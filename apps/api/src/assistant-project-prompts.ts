import { PERSONAL_ASSISTANT_PROMPTS } from './generated/personal-assistant-prompts.js'

export const assistantProjectDecisionSystem= PERSONAL_ASSISTANT_PROMPTS.projectDecision
export const assistantProjectCompactSystem= PERSONAL_ASSISTANT_PROMPTS.projectCompact
export const assistantProjectSystem=[PERSONAL_ASSISTANT_PROMPTS.intake, PERSONAL_ASSISTANT_PROMPTS.projectLegacyIntro, assistantProjectCompactSystem, PERSONAL_ASSISTANT_PROMPTS.projectLegacyInstructions, assistantProjectDecisionSystem].join('\n')
