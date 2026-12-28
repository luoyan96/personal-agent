// Compatible models sometimes wrap their complete JSON answer in Markdown.
// Only unwrap a single complete envelope. Leave schema, authority and source
// validation to each caller, and never search prose for executable objects.
export function modelJsonBody(text: string) {
  const trimmed = text.trim()
  return /^```[\t ]*(?:json)?\s*([\[{][\s\S]*[\]}])\s*```$/iu.exec(trimmed)?.[1] ?? trimmed
}

export function parseModelJson(text: string): unknown {
  return JSON.parse(modelJsonBody(text))
}
