export const assistantWordHeadingKey = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

export function assistantWordFigureNumber(caption: string) {
  const text = caption.normalize('NFKC').replace(/^[\[(【]\s*/u, '');
  const decimal = /^(?:(?:附?[图圖]|插[图圖])\s*|fig(?:ure)?(?:\.\s*|\s+))(\d+(?:[.\-‐‑–]\d+)*(?:[a-z](?![a-z]))?)/iu.exec(text)?.[1];
  if (decimal) return decimal.toLowerCase().replace(/[‐‑–]/gu, '-').replace(/(^|[.\-])0+(?=\d)/gu, '$1');
  const chinese = /^(?:附?[图圖]|插[图圖])\s*([零〇一二两兩三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两兩三四五六七八九])(?=$|[\s:、.,，。;；)\]】]|所示|中)/u.exec(text)?.[1];
  if (!chinese) return;
  const digit = (value: string) => '零一二三四五六七八九'.indexOf(value === '〇' ? '零' : /[两兩]/u.test(value) ? '二' : value);
  const [tens, ones] = chinese.split('十');
  return String(ones === undefined ? digit(tens) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0));
}

// A bare heading can declare placements. Mentions and captions in prose do not.
export function assistantWordGalleryNumbers(heading: string, limit = 8): string[] | undefined {
  const label = String.raw`(?:(?:附?[图圖]|插[图圖])\s*|fig(?:ures?|s)?(?:\.\s*|\s+))`;
  const number = String.raw`(\d{1,8})`;
  const separator = String.raw`\s*(?:[-‐‑–—−~〜至到]|\b(?:to|through)\b)\s*`;
  const pattern = new RegExp(`^${label}${number}(?:${separator}(?:${label})?${number})?$`, 'iu');
  const title = heading.trim().normalize('NFKC');
  // With a singular label and a compact hyphen, this can be one hierarchical number.
  if (/^(?:(?:附?[图圖]|插[图圖])\s*|fig(?:ure)?(?:\.\s*|\s+))\d+[-‐‑–]\d+$/iu.test(title)) return;
  const match = pattern.exec(title);
  if (!match) return;
  const start = Number(match[1]), end = Number(match[2] ?? match[1]);
  if (end < start || end - start >= limit) return [];
  return Array.from({ length: end - start + 1 }, (_, index) => String(start + index));
}

export function verifiedAssistantWordSectionSequence(guidance: unknown, reviewedHeadings: readonly string[]) {
  if (!Array.isArray(guidance) || reviewedHeadings.length < 2) return;
  const reviewed = new Set(reviewedHeadings.map(assistantWordHeadingKey));
  let sequence: string[] | undefined;
  for (const skill of guidance) {
    if (skill?.sourceRole !== 'template' || !Array.isArray(skill.references)) continue;
    const reference = skill.references[0];
    const summary: unknown = reference?.summary;
    if (typeof summary !== 'string' || !Array.isArray(reference.sources) ||
        !reference.sources.some((source: { excerpt?: unknown; sourceRole?: unknown }) =>
          typeof source?.excerpt === 'string' && source.excerpt.trim() &&
          (source.sourceRole === undefined || source.sourceRole === 'template'))) continue;
    const names = summary.trim().replace(/^[「『“]+|[」』”]+$/gu, '')
      .replace(/^一级(?:标题|章节|栏目)\s*[:：]\s*/u, '').replace(/[。；;.]+$/u, '').split(/[→⇒]/u).map(name => name.trim());
    if (names.length < 2 || names.length > 16 || names.some(name => !name || name.length > 160 || /[\r\n。；!?！？]/u.test(name))) continue;
    if (sequence && names.length <= sequence.length) continue;
    const keys = names.map(assistantWordHeadingKey);
    if (new Set(keys).size === names.length && keys.every(key => reviewed.has(key))) sequence = names;
  }
  return sequence;
}

export function verifiedAssistantWordSectionHeaders(guidance: unknown, reviewedHeadings: readonly string[]) {
  if (!Array.isArray(guidance)) return;
  const reviewed = new Set(reviewedHeadings.map(assistantWordHeadingKey));
  let suggested: string[] | undefined;
  for (const skill of guidance) {
    const headers: unknown = skill?.wordSectionHeaders;
    if (skill?.sourceRole !== 'template' || !Array.isArray(headers) || headers.length < 3 || headers.length > 8 ||
        headers.some(title => typeof title !== 'string' || title !== title.trim() || title.length < 2 || title.length > 80 ||
          /[\p{Cc}\p{Surrogate}\ufffe\uffff]/u.test(title))) continue;
    const keys = headers.map(assistantWordHeadingKey);
    const required = skill.wordSectionHeadersRequired === true;
    if (new Set(keys).size !== keys.length || !required && keys.some(key => !reviewed.has(key))) continue;
    if (verifiedAssistantWordSectionSequence([skill], headers)?.map(assistantWordHeadingKey).join('\n') !== keys.join('\n')) continue;
    if (required) return headers as string[];
    suggested ??= headers as string[];
  }
  return suggested;
}
