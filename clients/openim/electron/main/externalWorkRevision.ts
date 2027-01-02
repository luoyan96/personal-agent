import path from "node:path";
import type { ExternalRevisionCandidate } from "../../../../integrations/deepseek-harness/desktop/task-workspace";

export function revisionFormat(filename: string) {
  const extension = path.extname(filename).toLowerCase();
  if ([".doc", ".docx"].includes(extension)) return "word";
  if ([".md", ".markdown", ".txt"].includes(extension)) return "text";
  if ([".htm", ".html"].includes(extension)) return "html";
  return extension;
}

function stem(filename: string) {
  return path.basename(filename, path.extname(filename)).normalize("NFKC").toLowerCase()
    .replace(/(?:[\s_()-]+|(?:修改稿|校对稿|审阅稿|反馈稿|返修稿|修订稿|定稿|终稿)|v\d+(?:\.\d+)*|\d+)+$/iu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

export function sameRevisionName(a: string, b: string) {
  const left = stem(a), right = stem(b);
  return Boolean(left && right && (left === right || Math.min(left.length, right.length) >= 5 &&
    (left.startsWith(right) || right.startsWith(left))));
}

export function revisionTextEvidence(text: string, complete = true) {
  const normalized = text.normalize("NFC").replace(/\s+/gu, " ").trim();
  const words = normalized.normalize("NFKC").toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, "");
  const grams = new Set<string>();
  if (words.length >= 24) {
    const step = Math.max(1, Math.ceil(words.length / 20000));
    for (let i = 0; i + 4 <= words.length; i += step) grams.add(words.slice(i, i + 4));
  }
  return { normalized, length: words.length, grams, complete };
}

type TextEvidence = ReturnType<typeof revisionTextEvidence>;
type RevisionDocument = { filename: string; sha256: string; text?: TextEvidence };

function textSimilarity(a: TextEvidence, b: TextEvidence) {
  if (!a.grams.size || !b.grams.size) return 0;
  let common = 0;
  for (const gram of a.grams) if (b.grams.has(gram)) common++;
  return 2 * common / (a.grams.size + b.grams.size) * Math.min(a.length, b.length) / Math.max(a.length, b.length);
}

function revisionDifference(baseline: TextEvidence, incoming: TextEvidence) {
  const before = baseline.normalized, after = incoming.normalized;
  if (before === after) return;
  let position = 0;
  while (position < before.length && position < after.length && before[position] === after[position]) position++;
  const start = Math.max(0, position - 36);
  const end = position + 144;
  const fragment = (text: string) => `${start ? "…" : ""}${text.slice(start, end)}${text.length > end ? "…" : ""}`;
  return { before: fragment(before), after: fragment(after),
    partial: Boolean(start || before.length > end || after.length > end || !baseline.complete || !incoming.complete) };
}

export function rankRevisionCandidates(
  incoming: RevisionDocument,
  candidates: (Omit<ExternalRevisionCandidate, "match" | "difference"> & { text?: TextEvidence })[],
) {
  const ranked = candidates.map(({ text, ...candidate }) => {
    const similar = incoming.text && text ? textSimilarity(incoming.text, text) : 0;
    const sameName = sameRevisionName(incoming.filename, candidate.filename);
    const complete = text?.complete && incoming.text?.complete;
    const sameText = text?.normalized && text.normalized === incoming.text?.normalized;
    const match: ExternalRevisionCandidate["match"] = candidate.sha256 === incoming.sha256 ? "bytes" :
      sameText ? complete ? "content" : "partial" :
      similar >= 0.65 ? "similar" : sameName ? "name" : "manual";
    const score = match === "bytes" ? 1.2 : match === "content" ? 1.1 : match === "partial" ? 0.65 :
      match === "similar" ? complete ? similar : Math.min(similar, 0.78) : sameName ? 0.3 : 0;
    const difference = incoming.text && text && revisionDifference(text, incoming.text);
    return { candidate: { ...candidate, match, difference }, score };
  }).sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  const suggested = best && best.score >= 0.82 && (!next || best.score - next.score > 0.10) ? best.candidate.name : undefined;
  return { candidates: ranked.map(item => item.candidate), suggested };
}
