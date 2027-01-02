const originalRoles = ["template", "instructions", "checklist", "worked_example"] as const;
export type WritingReferenceRole = typeof originalRoles[number];
export type WritingEvidenceRole = WritingReferenceRole | "requirement" | "original";
export type WritingRevision = { relativePath: string; revision: string; sourceId?: string };
type Anchor = WritingRevision & { start: number; end: number; excerpt: string; sourceRole: WritingReferenceRole };
export type WritingOriginal = { text: string; truncated?: boolean; sha256: string; docx?: Buffer };
type Row = Record<string, unknown>;

export const writingRevisionKey = ({ relativePath, revision, sourceId }: WritingRevision) =>
  JSON.stringify(sourceId ? [sourceId, relativePath, revision] : [relativePath, revision]);
const row = (value: unknown): Row | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
const rows = (value: unknown): Row[] => Array.isArray(value)
  ? value.map(row).filter((item): item is Row => item !== undefined) : [];
const role = (value: unknown) => originalRoles.find(item => item === value);
const wordSectionMarker = "@deepchat-word-section-headers-v1 ";
const localPath = /(?:file:\/\/[^\s<>"']+|\b[a-z]:[\\/][^\r\n<>"']+|\\\\[^\s<>"']+|\/(?:Users|home|mnt|private|Volumes|root|tmp)\/[^\s<>"']+)/giu;

// Verify exact original anchors before preparing model-facing guidance.
export function redactWritingExampleValues(guidance: readonly unknown[]) {
  const masked = (value: unknown, example: boolean) => !example || typeof value !== "string" ? value : value
    .replace(/\p{N}|[零〇一二两三四五六七八九十百千万亿点]+(?=\s*(?:%|％|毫秒|秒|分钟|小时|毫米|厘米|米|克|毫升|升|摄氏度|个样本|倍))/gu,
      part => "□".repeat(part.length));
  return rows(guidance).map(skill => {
    const example = skill.sourceRole === "worked_example";
    return {
      ...skill, title:masked(skill.title, example),
      guidelines:Array.isArray(skill.guidelines) ? skill.guidelines.map(text => masked(text, example)) : undefined,
      examples:rows(skill.examples).map(item => ({ input:masked(item.input, true), output:masked(item.output, true) })),
      references:rows(skill.references).map(ref => {
        const sourceList = rows(ref.sources);
        const fromExample = example || sourceList.some(source => source.sourceRole === "worked_example");
        return {
          ...ref, title:masked(ref.title, fromExample), summary:masked(ref.summary, fromExample),
          sources:sourceList.map(source => ({
            ...source, excerpt:masked(source.excerpt, (source.sourceRole ?? skill.sourceRole) === "worked_example"),
          })),
        };
      }),
    };
  });
}

function sourceAnchors(skill: Row): Anchor[] {
  return rows(skill.references).flatMap(reference => rows(reference.sources).flatMap(source => {
    const { relativePath, revision, start, end, excerpt, sourceId } = source;
    const sourceRole = role(source.sourceRole ?? skill.sourceRole);
    if (typeof relativePath !== "string" || relativePath.length > 512 ||
      !relativePath.split("/").every(name => name.trim() && !/^\.{1,2}$/u.test(name.trim()) && !/[\\:\x00-\x1f\x7f]/u.test(name)) ||
      typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision) || !sourceRole ||
      (sourceId !== undefined && (typeof sourceId !== "string" || !/^[0-9a-f-]{36}$/u.test(sourceId))) ||
      typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
      typeof end !== "number" || end > 24000 || typeof excerpt !== "string" ||
      !excerpt.trim() || end !== start + excerpt.length) return [];
    return [{ relativePath, revision, start, end, excerpt, sourceRole, ...(typeof sourceId === "string" ? { sourceId } : {}) }];
  }));
}

export function writingOriginalRevisions(guidance: unknown) {
  return [...new Map(rows(guidance).flatMap(sourceAnchors).map(({ relativePath, revision, sourceId }) => {
    const original = { relativePath, revision, ...(sourceId ? { sourceId } : {}) };
    return [writingRevisionKey(original), original] as const;
  })).values()];
}

const visibleText = (text: string) => text.replace(localPath, path => "█".repeat(path.length));
const isUnredacted = (text: string) => !text.includes("█") && !text.includes("[本地资料目录]");

function part(text: string, start: number, end: number) {
  const raw = text.slice(start, end);
  const excerpt = raw.trim().replace(/[\ud800-\udbff]$/u, "");
  const offset = start + raw.indexOf(excerpt);
  return { start: offset, end: offset + excerpt.length, excerpt };
}

function windowParts(text: string, start: number, end: number, width: number, count: number) {
  const parts = [];
  for (let from = start; from < end && parts.length < count;) {
    let to = Math.min(end, from + width);
    if (to < end) {
      const lineEnd = text.lastIndexOf("\n", to - 1);
      if (lineEnd > from + width / 3) to = lineEnd + 1;
    }
    const section = part(text, from, to);
    if (section.excerpt && isUnredacted(section.excerpt)) parts.push(section);
    from = to;
  }
  return parts;
}

function sampleParts(text: string) {
  // Keep consecutive prose from different parts of the finished example.
  // The learned selector may only have anchored a list's item numbering.
  const markers = [...text.matchAll(/^###\s*第\s*\d+\s*页(?:\s*OCR|提取文字)\s*$/gmu)];
  const units = markers.length ? markers.map((mark, index) => ({
    start: mark.index + mark[0].length, end: markers[index + 1]?.index ?? text.length,
  })) : Array.from({ length: Math.ceil(text.length / 1900) }, (_, index) => ({
    start: index * 1900, end: Math.min((index + 1) * 1900, text.length),
  }));
  const paragraphs = units.flatMap(({ start, end }) => {
    const sample = windowParts(text, start, end, 900, 2);
    const substantive = sample.filter(({ excerpt }) => (excerpt.match(/\p{L}/gu)?.length ?? 0) >= 80 &&
      (excerpt.match(/[。！？；：.!?;:]/gu)?.length ?? 0) >= 2);
    return substantive.length ? [substantive[0]!] : [];
  });
  if (paragraphs.length <= 6) return paragraphs;
  return Array.from({ length: 6 }, (_, index) => paragraphs[Math.round(index * (paragraphs.length - 1) / 5)]!);
}

function originalParts(text: string, sourceRole: WritingReferenceRole, anchors: readonly Anchor[]) {
  const start = text.startsWith(wordSectionMarker) ? text.indexOf("\n") + 1 : 0;
  if (sourceRole === "worked_example") return sampleParts(text);
  if (sourceRole === "checklist") {
    // Include headings and every available item in source order within the budget.
    const groups = [...text.matchAll(/^(?:#{1,6}\s+|[一二三四五六七八九十]+[、．.]\s*)\S.*$/gmu)]
      .map(mark => mark.index).filter(index => index > start);
    const boundaries = [start, ...groups.slice(0, 23), text.length];
    let budget = 7000;
    return boundaries.slice(0, -1).flatMap((from, index) => {
      const to = Math.min(boundaries[index + 1]!, from + budget);
      budget -= Math.max(0, to - from);
      return windowParts(text, from, to, 1200, 8);
    });
  }
  if (start) return windowParts(text, start, Math.min(text.length, start + 3200), 900, 5);
  // A teaching source may be a long, partly scanned deck. The selected,
  // verified anchor gives the location of the relevant passage in the extract.
  const nearby = anchors.slice(0, 4).map(({ start, end }) => {
    const from = Math.max(0, start - 500);
    const firstLine = text.indexOf("\n", from);
    const to = Math.min(text.length, end + 1700);
    const lastLine = text.lastIndexOf("\n", to - 1);
    return part(text, firstLine >= from && firstLine < start ? firstLine + 1 : from, lastLine > end ? lastLine : to);
  }).filter(({ excerpt }) => isUnredacted(excerpt));
  return [...new Map(nearby.map(excerpt => [excerpt.start, excerpt])).values()];
}

export function enrichAssistantWritingGuidance(
  guidance: readonly unknown[],
  originals: ReadonlyMap<string, WritingOriginal>,
) {
  const seen = new Set<string>();
  const checked = new Map<string, WritingRevision & { sha256: string; truncated?: boolean }>();
  let remaining = 24000;
  return {
    guidance: guidance.map(value => {
      const skill = row(value);
      if (!skill) return value;
      const supplemental = sourceAnchors(skill).flatMap(anchor => {
        const key = writingRevisionKey(anchor);
        const cacheKey = JSON.stringify([key, anchor.sourceRole]);
        if (seen.has(cacheKey)) return [];
        const original = originals.get(key);
        if (!original) return [];
        const text = visibleText(original.text);
        if (text.slice(anchor.start, anchor.end) !== anchor.excerpt || !isUnredacted(anchor.excerpt)) return [];
        seen.add(cacheKey);
        const { relativePath, revision, sourceRole, sourceId } = anchor;
        const reference = { relativePath, revision, ...(sourceId ? { sourceId } : {}) };
        checked.set(key, { ...reference, sha256: original.sha256, truncated: original.truncated });
        const anchors = sourceAnchors(skill).filter(source => source.sourceRole === sourceRole &&
          writingRevisionKey(source) === key && text.slice(source.start, source.end) === source.excerpt);
        const sources = originalParts(text, sourceRole, anchors).flatMap(excerpt => {
          remaining -= excerpt.excerpt.length;
          return remaining >= 0 ? [{ ...reference, sourceRole, ...excerpt }] : [];
        });
        if (!sources.length) return [];
        const summary = {
          template: original.docx ? "原 Word 模板的可读结构及正文占位。文档版式以核验的原件为准。"
            : "写作体例资料中与已选锚点相邻的原文。整稿版式以主要模板原件为准。",
          instructions: "写作资料原文。仅按本次委托范围选用。",
          checklist: "核查清单原文按分组和原顺序列出。请对照本次交付中的适用项。",
          worked_example: "成稿中的行文片段。观察段落组织、论述次序、证据怎样随结论呈现。实例的事实、数字和技术方案不用于本次正文。",
        }[sourceRole];
        return [{ title: "核验的原件文字", summary, sources }];
      });
      return supplemental.length ? { ...skill, references: [...rows(skill.references), ...supplemental] } : value;
    }),
    // Constructed after the guidance map above has checked the original anchors.
    originals: [...checked.values()],
  };
}

export function selectAssistantWritingDocx(
  guidance: unknown, originals: ReadonlyMap<string, WritingOriginal>, optionalSections?: readonly string[],
) {
  const required = rows(guidance).find(skill => skill.sourceRole === "template" && skill.wordSectionHeadersRequired === true);
  const candidates = required ? [required] : rows(guidance).filter(skill => skill.sourceRole === "template");
  const verified = candidates.flatMap(skill => {
    const sections = skill.wordSectionHeaders;
    const sources = sourceAnchors(skill).filter(({ sourceRole, relativePath }) => sourceRole === "template" && /\.docx$/iu.test(relativePath));
    return [...new Map(sources.map(source => [writingRevisionKey(source), source])).entries()]
      .map(([key, { relativePath }]) => {
        const original = originals.get(key);
        if (!original?.docx) return { key };
        const text = visibleText(original.text);
        const anchors = sources.filter(source => writingRevisionKey(source) === key && text.slice(source.start, source.end) === source.excerpt);
        if (!anchors.length) return { key };
        const header = original.text.startsWith(wordSectionMarker) ? original.text.slice(wordSectionMarker.length, original.text.indexOf("\n")) : undefined;
        const verifiedSections = Array.isArray(sections) && sections.length && header === JSON.stringify(sections) &&
          sections.every(section => typeof section === "string" && section.trim() && anchors.some(({ excerpt }) => excerpt === section));
        const template = { bytes: original.docx, filename: relativePath.split('/').at(-1)!, sha256: original.sha256 };
        return { key, template, sections: verifiedSections ? sections as string[] : undefined };
      });
  });
  const matching = new Map(verified.flatMap(({ key, template, sections }) => template && sections &&
    (required || JSON.stringify(sections) === JSON.stringify(optionalSections)) ? [[key, { ...template, sections }] as const] : []));
  if (matching.size === 1) return { required: !!required, ambiguous: false, selected: matching.values().next().value };
  const unique = new Set(verified.map(({ key }) => key));
  const candidate = unique.size === 1 ? verified.find(({ template }) => template !== undefined) : undefined;
  return { required: !!required || unique.size === 1, ambiguous: unique.size > 1,
    selected: !required && candidate?.template ? { ...candidate.template, sections: candidate.sections } : undefined };
}

export function assistantWritingReferenceLocations(guidance: unknown) {
  return rows(guidance).flatMap(sourceAnchors).map(({ excerpt, sourceRole, relativePath }) =>
    ({ text: excerpt, role: sourceRole, source: relativePath }));
}
