import { renderAssistantWorkbenchOutput } from './assistantWorkbenchOutput';
import { inspectAssistantWordDraft, inspectAssistantWordTemplateFidelity, readAssistantWordTemplate } from './assistantWordTemplate';

export async function runWorkbenchWordTemplate(home: string, templateDocx: Buffer, document?: unknown) {
  if (document !== undefined) {
    const draft = await renderAssistantWorkbenchOutput('docx', document, home, { templateDocx, validateFigureSections: true });
    inspectAssistantWordTemplateFidelity(templateDocx, draft, (document as { title: string }).title);
    inspectAssistantWordDraft(draft);
    return draft;
  }
  const { sections } = readAssistantWordTemplate(templateDocx);
  return { sections: sections.map(({ header, bodyHeading }) => ({ header, bodyHeading })) };
}
