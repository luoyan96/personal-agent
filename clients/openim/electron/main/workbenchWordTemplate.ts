import { renderAssistantWorkbenchOutput } from './assistantWorkbenchOutput';
import { readAssistantWordTemplate } from './assistantWordTemplate';

export async function runWorkbenchWordTemplate(home: string, templateDocx: Buffer, document?: unknown) {
  if (document !== undefined) return renderAssistantWorkbenchOutput('docx', document, home,
    { templateDocx, validateFigureSections: true });
  const { sections } = readAssistantWordTemplate(templateDocx);
  return { sections: sections.map(({ header, bodyHeading }) => ({ header, bodyHeading })) };
}
