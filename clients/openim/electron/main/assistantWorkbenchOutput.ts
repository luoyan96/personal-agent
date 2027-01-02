import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow } from "electron";
import { researchPlugin } from "../utils/dshPlugin";
import { isWordMathInlineSymbol, wordMath } from './assistantWordMath';
import { addAssistantWordTemplateImages, assistantWordTemplateLayout, readAssistantWordTemplate, writeAssistantWordTemplate,
  type AssistantWordTemplateDraft } from './assistantWordTemplate';
const { assistantWordFigureNumber, assistantWordGalleryNumbers, assistantWordHeadingKey,
  assistantWordMaxFigures, workbenchHtmlEditMaxBytes } = require('./localDshRuntime') as typeof import('../../../../integrations/deepseek-harness/desktop/local-runtime');

const officeParts = {
  pptx: "ppt/presentation.xml",
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
} as const;
const wordTextLimit = 20000;

export type AssistantWorkbenchFormat = keyof typeof officeParts | "pdf" | "tex" | "html";

export function isAssistantWorkbenchFormat(value: unknown): value is AssistantWorkbenchFormat {
  return typeof value === "string" && (value === "pdf" || value === "tex" || value === "html" || Object.prototype.hasOwnProperty.call(officeParts, value));
}

export function readAssistantHtml(bytes: Buffer) {
  if (!bytes.length || bytes.length > workbenchHtmlEditMaxBytes) throw Error('本次网页修改的文件超出大小限制。');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0') || !/<[a-z][a-z0-9-]*(?:\s|\/?>)/i.test(text)) throw Error('文件无法作为 UTF-8 HTML 读取。');
  return text;
}

export function applyAssistantHtmlEdits(original: string, value: unknown) {
  const { replacements } = (value ?? {}) as { replacements?: { oldText?: unknown; newText?: unknown }[] };
  if (!Array.isArray(replacements) || !replacements.length || replacements.length > 20)
    throw Error('请给出 1 至 20 处需要替换的准确 HTML 片段。');
  let revised = original;
  for (const item of replacements) {
    const { oldText, newText } = item ?? {};
    if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string') throw Error('网页替换片段无效。');
    const at = revised.indexOf(oldText);
    if (at < 0 || revised.indexOf(oldText, at + 1) >= 0) throw Error('请用更明确的完整片段定位网页修改。');
    revised = revised.slice(0, at) + newText + revised.slice(at + oldText.length);
  }
  if (revised === original) throw Error('修订稿与原件一致，尚无修改可以交付。');
  const bytes = Buffer.from(revised, 'utf8');
  if (readAssistantHtml(bytes) !== revised) throw Error('修订稿包含无效的 UTF-8 文本。');
  return bytes;
}

function hasExpectedFormat(bytes: Buffer, format: AssistantWorkbenchFormat) {
  if (format === "html") return Boolean(readAssistantHtml(bytes));
  if (format === "pdf") {
    return /^%PDF-[12]\.\d/.test(bytes.subarray(0, 8).toString("ascii")) &&
      /%%EOF\s*$/.test(bytes.subarray(-1024).toString("ascii"));
  }
  if (format === "tex") {
    const document = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return !document.includes("\0") && /\\documentclass\b/.test(document) &&
      /\\begin\s*\{document\}[\s\S]+\\end\s*\{document\}/.test(document);
  }
  const AdmZip = require("adm-zip");
  const zip = new AdmZip({ input: bytes, readEntries: true });
  // Inspect the index only. Do not decompress model-generated ZIP data.
  return Boolean(zip.getEntry("[Content_Types].xml")?.header.size &&
    zip.getEntry(officeParts[format])?.header.size &&
    !zip.getEntries().some((entry: { entryName: string }) => /(?:vbaProject\.bin|activeX\/|embeddings\/)/i.test(entry.entryName)));
}

export async function readVerifiedAssistantWorkbenchOutput(file: string, format: AssistantWorkbenchFormat, expectedDigest: string) {
  const handle = await open(file, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 32 * 1024 * 1024) return;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) return;
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== expectedDigest) return;
    try {
      if (hasExpectedFormat(bytes, format)) return bytes;
    } catch { /* An unparseable file stays local for manual recovery. */ }
  } finally {
    await handle.close();
  }
}

export async function verifyAssistantWorkbenchOutput(file: string, format: AssistantWorkbenchFormat, expectedDigest: string) {
  if (await readVerifiedAssistantWorkbenchOutput(file, format, expectedDigest)) return expectedDigest;
}

type Section = { title: string; body: string; group?: string };
type Figure = { caption: string; nodes: string[]; sectionIndex: number };
type Document = { title: string; body?: string; sections?: Section[]; rows?: string[][]; figures?: unknown };
type WordOutputOptions = { templateSections?: readonly string[]; templateHeaders?: readonly string[]; validateFigureSections?: boolean;
  templateDocx?: Buffer; templateDocxSections?: readonly string[]; templatePptx?: Buffer };
type OfficeExporters = {
  makeDocx: (doc: { title: string; sections: { heading: string; body: string }[] }) => Buffer;
  makePptx: (doc: { title: string; slides: (Section & { layout: string })[] }) => Buffer;
  zipEntries: (entries: Record<string, string>) => Buffer;
};
// package/lib/workbench/office.js in the verified dsh-research-workbench 0.7.2 bundle.
const officeExporter = {
  byteLength: 17709,
  sha256: 'b1188859fce3bf4fb85104207b8861061cce5a836715ff906978ade318267a99',
};
const officeImporter = {
  byteLength: 17846,
  sha256: 'b0ff110045ff8dc8b347c0775d498b3bbdd7593f0817fc682e2e69a4f44071c3',
};
type ImportedSlide = { title: string; body: string; layout: string; footer: string };
type ImportedPresentation = { slides: ImportedSlide[]; map: { slides: { titleIndex: number | null; sourceBodyTexts: string[] }[] } };
type OfficeImporter = {
  parseImportedPptx: (bytes: Buffer) => ImportedPresentation;
  patchImportedOffice: (kind: 'pptx', bytes: Buffer, map: unknown, original: { slides: ImportedSlide[] }, revised: { slides: ImportedSlide[] }) => Buffer | null;
};
const markup = (value: string) => value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
  .replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

const wordFieldLabel = /(?:^|[，,。；;：:\n]\s*)(?<label>文档标题|文档名|题名|标题|正文内容|正文|内容)\s*(?:(?:叫(?:做)?|写(?:成|为)?|是|为|用)\s*)?[:：]?\s*/gu;
const quotedWordValue = /^(?:“([^”]+)”|「([^」]+)」|《([^》]+)》|"([^"]+)")/u;
const wordFileRequest = /^(?:(?:请|麻烦(?:你)?|帮我|给我|替我)\s*)*(?:(?:制作|生成|创建|新建|做|写)\s*(?:一份|一个)?\s*(?:Word\s*(?:文件|文档)?|\.docx\s*(?:文件|文档)?)|(?:把|将)\s*(?:做好的\s*)?(?:Word\s*(?:文件|文档)?|\.docx\s*(?:文件|文档)?|文件|文档)\s*(?:发回这里|发给我|发到这里|交回这里)|只(?:需要|需|要|写)(?:这两项|标题[和与及]正文))$/iu;

// Preserve literal fields when the rest is only the file request. Instructions
// that add requirements still go through the model and the same Word writer.
export function literalAssistantWordDocument(instructions: string, filename?: string) {
  const input = instructions.trim();
  const fields: Partial<Pick<Document, 'title' | 'body'>> = {};
  const remaining: string[] = [];
  let end = 0;
  for (const match of input.matchAll(wordFieldLabel)) {
    if (match.index < end) continue;
    const valueAt = match.index + match[0].length;
    const tail = input.slice(valueAt);
    const quoted = quotedWordValue.exec(tail);
    // Unquoted fields use a colon and occupy their own line.
    const plain = /[:：]\s*$/u.test(match[0]) && (match.index === 0 || input[match.index] === '\n')
      ? /^[^\r\n]+/u.exec(tail) : null;
    const value = quoted ? quoted.slice(1).find(part => part !== undefined) : plain?.[0].trim();
    if (!value?.trim()) return;
    const field = /^(?:正文|正文内容|内容)$/u.test(match.groups!.label!) ? 'body' : 'title';
    if (fields[field] !== undefined) return;
    fields[field] = value;
    remaining.push(input.slice(end, match.index));
    end = valueAt + (quoted ?? plain)![0].length;
  }
  remaining.push(input.slice(end));
  const directives = remaining.join('\n').split(/[，,。；;！!\r\n]/u).map(part => part.trim().replace(/[:：]$/u, '')).filter(Boolean);
  if (!fields.title || !fields.body || directives.some(part => {
    if (wordFileRequest.test(part)) return false;
    const named = /^(?:请\s*)?(?:文件名(?:用|为|是)?|命名为)\s*[:：]?\s*(.+)$/u.exec(part)?.[1];
    return !filename || ![filename, `“${filename}”`, `「${filename}」`, `《${filename}》`, `"${filename}"`].includes(named ?? '');
  })) return;
  return { title: fields.title, body: fields.body };
}

async function loadVerifiedOfficeModule(home: string, name: string, fingerprint: typeof officeExporter) {
  const directory = path.join(home, 'profiles', 'web', 'node_modules', researchPlugin.name);
  const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  if (manifest.name !== researchPlugin.name || manifest.version !== researchPlugin.version)
    throw Error('当前科研插件导出版本无法核验，请在工作台手动生成。');
  const handle = await open(path.join(directory, 'lib', 'workbench', name), 'r');
  const integrityError = '科研插件文件模块未通过完整性校验，请重新安装内置版本。';
  const bytes = Buffer.alloc(fingerprint.byteLength);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== bytes.length) throw Error(integrityError);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== fingerprint.sha256)
      throw Error(integrityError);
  } finally { await handle.close(); }
  // The profile is writable. Execute the verified snapshot rather than reopening its path.
  return import(`data:text/javascript;base64,${bytes.toString('base64')}`);
}

async function officeExporters(home: string) {
  return await loadVerifiedOfficeModule(home, 'office.js', officeExporter) as OfficeExporters;
}

export async function inspectWorkbenchPresentationTemplate(home: string, bytes: Buffer) {
  const office = await loadVerifiedOfficeModule(home, 'office-import.js', officeImporter) as OfficeImporter;
  return office.parseImportedPptx(bytes).map.slides.map(({ titleIndex, sourceBodyTexts }) => ({
    hasTitle: titleIndex !== null, paragraphsByBodyBox: sourceBodyTexts.map(text => text.split('\n').length),
  }));
}

async function presentationFromTemplate(home: string, bytes: Buffer, sections: Section[]) {
  const office = await loadVerifiedOfficeModule(home, 'office-import.js', officeImporter) as OfficeImporter;
  const original = office.parseImportedPptx(bytes);
  if (original.slides.length !== sections.length) throw Error('套用 PPT 原件时，每页需要一项内容，页数和页序须与模板一致。');
  const slides = original.slides.map((slide, index) => ({ ...slide, title: sections[index].title, body: sections[index].body }));
  const output = office.patchImportedOffice('pptx', bytes, original.map, original, { slides });
  if (!output) throw Error('当前内容不能写入原有的 PPT 文本框。请按原模板的文本框和段落数量填写，复杂改动请在 PPT 工作台打开原件副本。');
  return output;
}

function wordFigures(value: unknown, sectionCount: number): Figure[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > assistantWordMaxFigures)
    throw Error(`Word 最多可插入 ${assistantWordMaxFigures} 张结构示意图。`);
  const label = (text: unknown, limit: number): text is string => typeof text === 'string' && Boolean(text.trim()) &&
    text.length <= limit && !/[\p{Cc}\p{Surrogate}\ufffe\uffff]|<\s*[!?/]?[a-z][^>]*>|\b(?:https?|ftp|file|data):|(?:^|\s)(?:[\\/]|[a-z]:[\\/])/iu.test(text);
  let previous = 0;
  return value.map(figure => {
    if (!figure || typeof figure !== 'object' || Array.isArray(figure) ||
        Object.keys(figure).some(key => !['caption', 'nodes', 'sectionIndex'].includes(key)) ||
        !label(figure.caption, 100) || !Array.isArray(figure.nodes) || figure.nodes.length < 2 ||
        figure.nodes.length > 7 || !figure.nodes.every((node: unknown) => label(node, 52)))
      throw Error('请用图题和 2 至 7 个短文字节点描述示意图。');
    const section = figure.sectionIndex === undefined ? sectionCount : figure.sectionIndex;
    if (!Number.isInteger(section) || section < previous || section > sectionCount ||
        (figure.sectionIndex !== undefined && section < 1))
      throw Error('示意图须按正文顺序关联存在的章节。');
    previous = section;
    return { caption: figure.caption.trim(), nodes: figure.nodes.map((node: string) => node.trim()), sectionIndex: section };
  });
}

type WordDiagram = { reference: string; xml: string };
const wordFigureReferences = /(?:(?:附?[图圖]|插[图圖])\s*|\bfig(?:ure)?(?:\.\s*|\s+))\d+(?:[.\-‐‑–]\d+)*(?:[a-z](?![a-z]))?|(?:附?[图圖]|插[图圖])\s*[零〇一二两兩三四五六七八九十]+(?=$|[\s:、.,，。;；)\]】]|所示|中)/giu;
function wordBodyWithDiagrams(blocks: WordBlock[], diagrams: WordDiagram[] = [], gallery = false) {
  if (!blocks.length) return diagrams.map(diagram => diagram.xml).join('');
  if (!diagrams.length) return blocks.map(block => block.xml).join('');
  const locations = new Map<string, number>();
  let lastContent = 0;
  blocks.forEach(({ text }, index) => {
    if (text !== undefined && !text.trim()) return;
    lastContent = index;
    for (const match of (text ?? '').normalize('NFKC').matchAll(wordFigureReferences)) {
      const number = assistantWordFigureNumber(match[0]);
      if (number !== undefined && !locations.has(number)) locations.set(number, index);
    }
  });
  const anchored = new Map<number, string>();
  for (const diagram of diagrams) {
    const index = gallery ? lastContent : locations.get(diagram.reference) ?? lastContent;
    anchored.set(index, (anchored.get(index) ?? '') + diagram.xml);
  }
  return blocks.map(({ xml, text }, index) => {
    const figure = anchored.get(index);
    if (!figure) return xml;
    // A short reference paragraph can travel with its drawing. A long
    // paragraph may span pages, so only keep the drawing and caption together.
    const linked = text && text.length <= 160 ? wordKeepNext(xml) : xml;
    return linked + figure;
  }).join('');
}

function wordFigureLayout(figures: Figure[]) {
  const variants = new Map<string, Map<string, { variant: number; imageIndex: number }>>();
  const images: Figure[] = [];
  const placements = figures.map(figure => {
    const number = assistantWordFigureNumber(figure.caption);
    if (number === undefined) {
      const imageIndex = images.push(figure) - 1;
      return { ...figure, imageIndex };
    }
    const diagrams = variants.get(number) ?? new Map<string, { variant: number; imageIndex: number }>();
    const nodes = JSON.stringify(figure.nodes.map(assistantWordHeadingKey));
    const image = diagrams.get(nodes) ?? { variant: diagrams.size + 1, imageIndex: images.push(figure) - 1 };
    diagrams.set(nodes, image);
    variants.set(number, diagrams);
    return { ...figure, reference: number, ...image };
  });
  let next = 1;
  const labeled = placements.map(figure => {
    if ('reference' in figure && figure.reference !== undefined) {
      const caption = variants.get(figure.reference)!.size === 1 ? figure.caption : `${figure.caption}（同号不同示意，第${figure.variant}幅）`;
      return { ...figure, reference: figure.reference, caption };
    }
    while (variants.has(String(next))) next++;
    const reference = String(next++);
    return { ...figure, reference, caption: `图${reference}　${figure.caption}` };
  });
  return { figures: labeled, images };
}

type LabeledWordFigure = ReturnType<typeof wordFigureLayout>['figures'][number];

class WordFigurePlacementError extends Error {
  constructor(readonly sectionIndex: number, message: string) { super(message); }
}

function wordFigurePlacements(figures: LabeledWordFigure[], original: Figure[], sections: Section[] = [], check = false) {
  const bySection = new Map<number, LabeledWordFigure[]>();
  const explicit = new Map<string, Map<number, LabeledWordFigure>>();
  figures.forEach((figure, index) => {
    const local = bySection.get(figure.sectionIndex) ?? [];
    local.push(figure);
    bySection.set(figure.sectionIndex, local);
    if (assistantWordFigureNumber(original[index].caption) !== figure.reference) return;
    const equivalents = explicit.get(figure.reference) ?? new Map<number, LabeledWordFigure>();
    if (!equivalents.has(figure.imageIndex)) equivalents.set(figure.imageIndex, figure);
    explicit.set(figure.reference, equivalents);
  });
  const galleries = new Set<number>();
  if (!check) return { bySection, galleries };
  for (const [index, section] of sections.entries()) {
    const references = assistantWordGalleryNumbers(section.title, assistantWordMaxFigures);
    if (!references) continue;
    if (!references.length) throw new WordFigurePlacementError(index + 1, `章节「${section.title}」的图号范围无效或超出可插入的图数。`);
    const position = index + 1;
    const local = bySection.get(position) ?? [];
    const placements = references.flatMap(reference => {
      const matches = local.filter(figure => figure.reference === reference);
      if (matches.length) return matches;
      const candidates = explicit.get(reference);
      if (candidates?.size !== 1) throw new WordFigurePlacementError(index + 1, `章节「${section.title}」未找到可唯一对应的图 ${reference}。`);
      const [source] = candidates.values();
      return [{ ...source, sectionIndex: position }];
    });
    bySection.set(position, [...placements, ...local.filter(figure => !references.includes(figure.reference))]);
    galleries.add(position);
  }
  return { bySection, galleries };
}

export function assistantWordFigurePlacementProblem(document: Document) {
  const submitted = wordFigures(document.figures, document.sections?.length ?? 0);
  try { wordFigurePlacements(wordFigureLayout(submitted).figures, submitted, document.sections, true); }
  catch (error) {
    if (!(error instanceof WordFigurePlacementError)) throw error;
    return { sectionIndex: error.sectionIndex, message: error.message };
  }
}

const wordFigureWidth = 880;
const wordFigureHeight = (count: number) => 20 + 62 * count + 22 * (count - 1);
// The renderer reads escaped JSON from an inert DOM element. This fixed code
// never interpolates labels, file paths, or URLs into executable JavaScript.
const drawWordFigures = String.raw`JSON.parse(document.getElementById('figure-data').textContent).map(({ nodes, width, height, monochrome }, index) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  const centre = width / 2;
  context.font = '600 22px "Microsoft YaHei UI", "Noto Sans CJK SC", system-ui, sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  nodes.forEach((node, row) => {
    const top = 10 + row * 84;
    context.beginPath();
    context.roundRect(25, top + 1, width - 50, 60, 8);
    context.fillStyle = monochrome ? '#fff' : 'rgb(' + (234 + index * 3) + ',245,250)';
    context.fill();
    context.strokeStyle = monochrome ? '#000' : '#39738f';
    context.lineWidth = 2;
    context.stroke();
    const lines = [''];
    for (const character of node) {
      const last = lines.length - 1;
      if (lines.length === 2 || context.measureText(lines[last] + character).width <= width - 90) lines[last] += character;
      else lines.push(character);
    }
    context.fillStyle = monochrome ? '#000' : '#142a3c';
    lines.forEach((text, line) => context.fillText(text, centre, top + 31 + (line - (lines.length - 1) / 2) * 26, width - 90));
    if (row === nodes.length - 1) return;
    const gap = top + 62;
    context.fillStyle = monochrome ? '#000' : '#39738f';
    context.fillRect(centre - 1.5, gap, 3, 13);
    context.beginPath();
    context.moveTo(centre - 6, gap + 12);
    context.lineTo(centre + 6, gap + 12);
    context.lineTo(centre, gap + 20);
    context.fill();
  });
  return canvas.toDataURL('image/png');
})`;

async function renderWordFigures(figures: Figure[], monochrome = false) {
  if (!figures.length) return [];
  const stage = new BrowserWindow({ show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  const inputs = figures.map(({ nodes }) => ({ nodes, width: wordFigureWidth, height: wordFigureHeight(nodes.length), monochrome }));
  const html = `<!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><div id="figure-data" hidden>${markup(JSON.stringify(inputs))}</div>`;
  const error = '工作台未能生成完整的示意图。';
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const render = async () => {
      await stage.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
      return stage.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: drawWordFigures }]);
    };
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(Error(error)), 10000); });
    const values: unknown = await Promise.race([render(), deadline]);
    if (!Array.isArray(values) || values.length !== inputs.length) throw Error(error);
    const pngPrefix = 'data:image/png;base64,';
    return values.map((value, index) => {
      if (typeof value !== 'string' || !value.startsWith(pngPrefix) || value.length > 3 * 1024 * 1024) throw Error(error);
      const png = Buffer.from(value.slice(pngPrefix.length), 'base64');
      const { width, height } = inputs[index];
      if (png.length < 1024 || png.length > 2 * 1024 * 1024 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw Error(error);
      return { png, ratio: height / width };
    });
  } catch { throw Error(error); }
  finally { clearTimeout(timeout); stage.destroy(); }
}

function inlineFigure(pngName: string, relationship: string, number: number, caption: string, ratio: number, cx = 5181600, notes: string[] = []) {
  const cy = Math.round(cx * ratio);
  return [
    '<w:p><w:pPr><w:keepLines/><w:spacing w:before="160" w:after="180" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>',
    '<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
    ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"',
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" distT="0" distB="0" distL="0" distR="0">',
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${number}" name="Figure ${number}" descr="${caption}"/>`,
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>`,
    `<pic:nvPicPr><pic:cNvPr id="0" name="${pngName}"/><pic:cNvPicPr/></pic:nvPicPr>`,
    `<pic:blipFill><a:blip r:embed="${relationship}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`,
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`,
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>',
    '</wp:inline></w:drawing></w:r><w:r><w:br/></w:r>',
    `<w:r><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t xml:space="preserve">${caption}</w:t></w:r>`,
    ...notes.map(note => `<w:r><w:br/></w:r>${wordInlineRuns(note)}`), '</w:p>',
  ].join('');
}

function wordTextRun(text: string, bold = false) {
  return `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${markup(text)}</w:t></w:r>`;
}

function wordParagraph(style: string, line: string, keepNext = false, runs = wordTextRun(line)) {
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${keepNext ? '<w:keepNext/>' : ''}</w:pPr>${runs}</w:p>`;
}

function wordKeepNext(xml: string) {
  if (xml.includes('<w:keepNext/>')) return xml;
  return xml.replace(/^(<w:p><w:pPr>(?:<w:pStyle [^>]+\/>)?)/u, '$1<w:keepNext/>');
}

function wordInlineRuns(line: string, bold = false) {
  const delimiters = /(?<code>`+)[^`]*\k<code>|\\\((?<parenthesized>.+?)\\\)|(?<![\\$])\$(?![\s$])(?<dollars>[^$]+?)(?<![\s\\])\$(?![$\d])|(?<![\\a-zA-Z:])(?<bare>\\(?<command>[a-zA-Z]+)(?:[_^](?:\{[^{}\r\n]+\}|\\[a-zA-Z]+|[\p{L}\p{N}])){0,2})(?![a-zA-Z\\/])/gu;
  const argumentsAt = /^(?:[ \t]*(?:\{[^{}\r\n]+\}|\\[a-zA-Z]+|[\p{L}\p{N}]))/u;
  let offset = 0, result = '';
  for (const match of line.matchAll(delimiters)) {
    if (match.index < offset) continue;
    const { parenthesized, dollars, bare, command } = match.groups!;
    let source = parenthesized ?? dollars ?? (isWordMathInlineSymbol(command) ? bare : undefined);
    if (bare && command && !source && bare === '\\' + command) {
      const count = /^[dt]?frac$/u.test(command) ? 2 :
        /^(?:bar|overline|widehat|hat|vec|dot|ddot|widetilde|tilde)$/u.test(command) ? 1 : 0;
      const start = match.index + bare.length;
      let end = start;
      for (let argument = 0; argument < count; argument++) {
        const value = argumentsAt.exec(line.slice(end))?.[0];
        if (!value) { end = start; break; }
        end += value.length;
      }
      if (end > start) source = line.slice(match.index, end);
    }
    if (!source) continue;
    const equation = wordMath(source, markup);
    if (!equation) continue;
    if (match.index > offset) result += wordTextRun(line.slice(offset, match.index), bold);
    result += equation;
    offset = match.index + (bare ? source.length : match[0].length);
  }
  return result + (offset < line.length || !result ? wordTextRun(line.slice(offset), bold) : '');
}

function pipeTableRow(line: string): string[] | undefined {
  const text = line.trim();
  const cells: string[] = [];
  let cell = '';
  for (let i = text.startsWith('|') ? 1 : 0; i < text.length; i++) {
    const character = text[i], next = text[i + 1];
    if (character === '\\' && (next === '|' || next === '\\')) {
      cell += next === '|' ? '|' : '\\\\';
      i++;
    } else if (character === '|') {
      cells.push(cell.trim());
      if (i === text.length - 1) return cells;
      cell = '';
    } else cell += character;
  }
  cells.push(cell.trim());
  if (cells.length >= 2) return cells;
}

function wordTable(rows: string[][]) {
  const width = Math.floor(9000 / rows[0].length);
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side =>
    `<w:${side} w:val="single" w:sz="4" w:color="B7C9D8"/>`).join('');
  const grid = rows[0].map(() => `<w:gridCol w:w="${width}"/>`).join('');
  const contents = rows.map((row, index) => {
    const header = index === 0;
    const cells = row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:fill="EAF1F7"/>' : ''}</w:tcPr>` +
      `<w:p><w:pPr>${header ? '<w:keepNext/><w:keepLines/>' : ''}<w:spacing w:before="80" w:after="80" w:line="270" w:lineRule="auto"/>` +
      `</w:pPr>${wordInlineRuns(cell, header)}</w:p></w:tc>`).join('');
    return `<w:tr>${header ? '<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${borders}</w:tblBorders>` +
    `<w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${contents}</w:tbl>`;
}

function wordTableAt(lines: string[], index: number) {
  const header = pipeTableRow(lines[index]);
  if (!header || header.length < 2) return;
  const divider = pipeTableRow(lines[index + 1] ?? '');
  const markdown = divider?.length === header.length && divider.every(cell => /^:?-{3,}:?$/u.test(cell));
  const framed = (line: string) => line.startsWith('|') && line.endsWith('|');
  if (!markdown && (lines[index - 1]?.trim() || !framed(lines[index].trim()))) return;
  const rows = [header];
  let end = index + (markdown ? 2 : 1);
  for (; end < lines.length && lines[end].trim(); end++) {
    if (!markdown && !framed(lines[end].trim())) break;
    const row = pipeTableRow(lines[end]);
    if (!row || row.length !== header.length) {
      if (!markdown || row) return;
      break;
    }
    rows.push(row);
  }
  if (rows.length < (markdown ? 2 : 3) || (!markdown && lines[end]?.trim())) return;
  return { end, xml: wordTable(rows) };
}

type WordBlock = { xml: string; text?: string; heading?: boolean; headingText?: string };

function keepWordSectionLabels(blocks: WordBlock[]) {
  let following = blocks.length;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    const label = block.text?.trim();
    if (label === '') continue;
    const next = blocks[following];
    // Short unmarked labels remain body text, but travel with the material they introduce.
    const plainLabel = label && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} \t()（）/\-–—&、]{0,39}[:：]?$/u.test(label) &&
      (next?.text === undefined || next.text.trim().length > label.length + 12);
    if (next && (block.heading || plainLabel && !next.heading)) {
      for (let linked = index; linked < following; linked++) blocks[linked].xml = wordKeepNext(blocks[linked].xml);
    }
    following = index;
  }
  return blocks;
}

function wordSectionBlocks(text: string, parentLevel: number): WordBlock[] {
  if (!text.trim()) return [];
  const lines = text.split(/\r\n?|\n/u);
  const contents: WordBlock[] = [];
  const plain = (line: string) => ({ xml: wordParagraph('BodyText', line) });
  let literalFence: string | undefined;
  for (let i = 0; i < lines.length;) {
    const line = lines[i], trimmed = line.trim();
    const fence = /^(?:`{3,}|~{3,})/u.exec(trimmed)?.[0];
    if (literalFence || fence) {
      if (literalFence && trimmed === fence && fence.startsWith(literalFence)) literalFence = undefined;
      else literalFence ??= fence;
      contents.push(plain(line));
      i++;
      continue;
    }
    const display = /^(\$\$|\\\[)/u.exec(trimmed)?.[0];
    if (display) {
      const closing = display === '$$' ? '$$' : '\\]';
      const first = trimmed.slice(display.length);
      let end = i;
      while (end < lines.length && !(end === i ? first : lines[end].trim()).endsWith(closing)) end++;
      if (end < lines.length) {
        const expression = [first, ...lines.slice(i + 1, end + 1)].join('\n').trimEnd().slice(0, -closing.length);
        const equation = wordMath(expression, markup);
        if (equation) {
          contents.push({ xml: `<w:p><w:pPr><w:pStyle w:val="BodyText"/><w:keepLines/><w:jc w:val="center"/></w:pPr>` +
            `<m:oMathPara><m:oMathParaPr><m:jc m:val="centerGroup"/></m:oMathParaPr>${equation}</m:oMathPara></w:p>` });
          i = end + 1;
          continue;
        }
      }
      contents.push(...lines.slice(i, end + 1).map(plain));
      i = end + 1;
      continue;
    }
    const table = wordTableAt(lines, i);
    if (table) {
      contents.push({ xml: table.xml });
      i = table.end;
      continue;
    }
    const heading = /^(#{1,6})[ \t]+(.+)$/u.exec(trimmed);
    if (heading) {
      const level = Math.max(parentLevel + 1, heading[1].length);
      contents.push({ xml: wordParagraph(`Heading${level}`, heading[2], true), heading: true, headingText: heading[2] });
    } else contents.push({ xml: wordParagraph('BodyText', line, false, wordInlineRuns(line)), text: line });
    i++;
  }
  return keepWordSectionLabels(contents);
}

function wordTemplateSectionStarts(sections: Section[], template: readonly string[]) {
  const groups = sections.flatMap(({ group, title }, index) => {
    const prior = sections[index - 1];
    const name = assistantWordHeadingKey(group ?? title);
    return prior && group && name === assistantWordHeadingKey(prior.group ?? '') ? [] : [{ name, index }];
  });
  const expected = template.map(assistantWordHeadingKey);
  const actual = groups.filter(({ name }) => expected.includes(name));
  if (actual.length !== expected.length || actual.some(({ name }, index) => name !== expected[index]))
    throw Error('Word 一级组成部分与已确认的模板顺序不一致。');
  return new Set(groups.flatMap(({ name, index }, position) => index > 0 &&
    (expected.includes(name) || expected.includes(groups[position - 1].name)) ? [index] : []));
}

function endWordSection(contents: string, properties: string) {
  const paragraph = contents.lastIndexOf('<w:p>');
  if (paragraph < contents.lastIndexOf('</w:tbl>') || paragraph < 0)
    return contents + `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${properties}</w:pPr></w:p>`;
  const endProperties = contents.indexOf('</w:pPr>', paragraph);
  if (endProperties < 0) throw Error('Word 分节位置无法核验。');
  return contents.slice(0, endProperties) + properties + contents.slice(endProperties);
}

function writeWordSectionHeaders(zip: {
  readAsText: (entry: string) => string;
  addFile: (entry: string, value: Buffer) => void;
  updateFile: (entry: string, value: Buffer) => void;
}, titles: readonly string[]) {
  const relPart = 'word/_rels/document.xml.rels', typesPart = '[Content_Types].xml';
  const relationships = zip.readAsText(relPart), types = zip.readAsText(typesPart);
  if (!relationships.includes('</Relationships>') || !types.includes('</Types>'))
    throw Error('Word 页眉关系无法核验。');
  const refs = new Map<string, string>();
  const relationNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  let links = '', overrides = '';
  for (const title of new Set(titles)) {
    const number = refs.size + 1, file = `header-assistant-${number}.xml`, id = `rIdAssistantHeader${number}`;
    const text = title ? `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>${wordTextRun(title, true)}</w:p>` : '<w:p/>';
    zip.addFile(`word/${file}`, Buffer.from(
      `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${text}</w:hdr>`));
    links += `<Relationship Id="${id}" Type="${relationNs}/header" Target="${file}"/>`;
    overrides += `<Override PartName="/word/${file}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`;
    refs.set(title, `<w:headerReference xmlns:r="${relationNs}" w:type="default" r:id="${id}"/>`);
  }
  zip.updateFile(relPart, Buffer.from(relationships.replace('</Relationships>', links + '</Relationships>')));
  zip.updateFile(typesPart, Buffer.from(types.replace('</Types>', overrides + '</Types>')));
  return refs;
}

async function wordOriginalTemplate(document: Document, options: WordOutputOptions) {
  const template = readAssistantWordTemplate(options.templateDocx!);
  const sections = document.sections ?? [{ title: document.title, body: document.body! }];
  const layout = assistantWordTemplateLayout(template, sections, options.templateDocxSections);
  const submitted = wordFigures(document.figures, document.sections?.length ?? 0);
  const { figures, images } = wordFigureLayout(submitted);
  const { bySection, galleries } = wordFigurePlacements(figures, submitted, document.sections, options.validateFigureSections);
  const rendered = addAssistantWordTemplateImages(template, await renderWordFigures(images, true));
  const drafts: AssistantWordTemplateDraft[][] = template.sections.map(() => []);
  let drawing = Math.max(0, ...[...template.xml.entries()].filter(([name]) => /^word\/(?:header|footer)\d+\.xml$/u.test(name))
    .flatMap(([, xml]) => [...xml.matchAll(/<wp:docPr\b[^>]*\bid="(\d+)"/gu)].map(match => Number(match[1]))));
  for (const [index, section] of sections.entries()) {
    const target = layout.targets[index];
    const physical = template.sections[target];
    const position = document.sections ? index + 1 : 0;
    const local = bySection.get(position) ?? [];
    const figurePage = Boolean(local.length && physical.figureSlot);
    let text = section.body;
    const firstLines = text.trimStart().split(/\r\n?|\n/u);
    const leading = new Set([section.title, section.group, layout.titles[target], document.title].filter(Boolean).map(assistantWordHeadingKey));
    while (firstLines.length > 1 && leading.has(assistantWordHeadingKey(firstLines[0].replace(/^#{1,6}\s+/u, '')))) firstLines.shift();
    if (document.sections) text = firstLines.join('\n').trim();
    const literal = document.body !== undefined;
    const blocks = literal ? text.split(/\r\n?|\n/u).map(line => ({ text: line, xml: wordParagraph('BodyText', line) })) :
      wordSectionBlocks(text, section.group && section.group !== section.title ? 2 : 1);
    const gallery = figurePage ? wordGalleryContents(blocks, local, layout.titles[target]) : undefined;
    const diagram = local.map((figure, index) => {
      const { file, id, ratio } = rendered[figure.imageIndex];
      const notes = gallery?.notes.get(index);
      const width = physical.width * 635, height = physical.height * 635;
      const available = height * 0.8 - (notes?.length ?? 0) * 260000;
      const cx = Math.floor(Math.min(width, available / ratio, 5181600));
      if (cx <= 0) throw Error('Word 原始模板没有可用于插图的版面。');
      return { reference: figure.reference, xml: inlineFigure(file, id, ++drawing, markup(figure.caption), ratio, cx, notes) };
    });
    const contents = gallery ? gallery.blocks.map(block => block.xml).join('') + diagram.map(item => item.xml).join('') :
      wordBodyWithDiagrams(blocks, diagram, galleries.has(position));
    if (diagram.some(item => !contents.includes(item.xml))) throw Error('Word 附图未能写入原始模板中的对应章节。');
    drafts[target].push({ title: section.title, group: section.group, contents, figurePage, literalBody: literal });
  }
  return writeAssistantWordTemplate(template, document.title, drafts);
}

function wordGalleryContents(blocks: WordBlock[], figures: LabeledWordFigure[], sectionTitle: string) {
  const referenceAt = new Map<string, number>();
  figures.forEach(({ reference }, index) => { if (!referenceAt.has(reference)) referenceAt.set(reference, index); });
  const labelKey = (line: string) => {
    const clean = line.trim().normalize('NFKC').replace(/[。.:：]+$/u, '');
    const reference = [...clean.matchAll(wordFigureReferences)][0];
    return reference?.index === 0
      ? assistantWordFigureNumber(reference[0]) + ':' + assistantWordHeadingKey(clean.slice(reference[0].length).replace(/^[\s:、.-]+/u, ''))
      : assistantWordHeadingKey(clean);
  };
  const captions = new Set(figures.map(figure => labelKey(figure.caption)));
  const notes = new Map<number, string[]>();
  const prose = blocks.filter(block => {
    const line = block.headingText ?? block.text;
    if (line === undefined) return true;
    const clean = line.trim().normalize('NFKC');
    if (!clean || captions.has(labelKey(clean))) return false;
    const label = clean.replace(/[。.:：]+$/u, '');
    const declaration = assistantWordGalleryNumbers(label);
    if (declaration?.length && declaration.every(number => referenceAt.has(number))) return false;
    const matches = [...clean.matchAll(wordFigureReferences)].map(match => assistantWordFigureNumber(match[0]));
    if (!matches.length || matches.some(number => number === undefined || !referenceAt.has(number))) return true;
    const mentions = clean.replace(wordFigureReferences, '§');
    const normalizedTitle = sectionTitle.normalize('NFKC');
    const withNoSectionPrefix = normalizedTitle && mentions.startsWith(normalizedTitle) ? mentions.slice(normalizedTitle.length).trim() : mentions;
    const nonempty = withNoSectionPrefix.split(/[，,。;；]+/u).map(part => part.trim().replace(/[.!。！:：]+$/u, '')).filter(Boolean);
    if (nonempty.length && nonempty.every(part =>
      /^(?:(?:见|请见|参见|详见|请参阅|参阅|如)\s*)?§(?:\s*所示)?$/u.test(part) ||
      /^(?:(?:采用|使用|沿用|同)\s*[\p{Script=Han}]{0,12})§$/u.test(part) ||
      /^(?:(?:please\s+)?(?:see|refer\s+to)\s+(?:the\s+(?:original\s+)?)?)?§(?:\s+(?:above|below|as shown))?$/iu.test(part))) return false;
    const index = referenceAt.get(matches[0]!)!;
    const context = notes.get(index) ?? [];
    // A short description travels with its drawing. Longer prose can flow normally.
    if (!block.heading && context.length < 2 && clean.length <= 160) {
      notes.set(index, [...context, line]);
      return false;
    }
    return true;
  });
  return { blocks: prose, notes };
}

async function wordDocument(document: Document, exporters: OfficeExporters, options: WordOutputOptions) {
  const paragraphs = (style: string, value: string) => value.split(/\r\n?|\n/u).map(line => wordParagraph(style, line, true)).join('');
  // Reuse the verified exporter's package, styles, and page setup. Supply the
  // actual paragraphs here because its section format always inserts numbers.
  const AdmZip = require("adm-zip");
  const zip = new AdmZip(exporters.makeDocx({ title: document.title, sections: [] }));
  const part = officeParts.docx;
  const body = /<w:body>[\s\S]*?(<w:sectPr>[\s\S]*?<\/w:sectPr>)<\/w:body>/u;
  const main: string = zip.readAsText(part);
  const properties = body.exec(main)?.[1];
  if (!properties) throw Error('科研插件的 Word 文档结构无法核验。');
  const physical = options.templateHeaders?.length && document.sections ? options.templateHeaders : undefined;
  const sections = physical ?? options.templateSections;
  const starts = sections?.length && document.sections ? wordTemplateSectionStarts(document.sections, sections) : new Set<number>();
  const headerTitles = new Map(physical?.map(title => [assistantWordHeadingKey(title), title]));
  const headerAt = (index: number) => {
    const section = document.sections?.[index];
    return section ? headerTitles.get(assistantWordHeadingKey(section.group ?? section.title)) ?? '' : '';
  };
  const headers = physical && writeWordSectionHeaders(zip, [0, ...starts].map(headerAt));
  const sectionProperties = (index: number) => properties.replace('<w:sectPr>', () =>
    '<w:sectPr>' + (headers ? headers.get(headerAt(index)) ?? '' : '') + (starts.size ? '<w:type w:val="nextPage"/>' : ''));
  const submittedFigures = wordFigures(document.figures, document.sections?.length ?? 0);
  const { figures, images: imageFigures } = wordFigureLayout(submittedFigures);
  const { bySection, galleries } = wordFigurePlacements(figures, submittedFigures, document.sections, options.validateFigureSections);
  const images = await renderWordFigures(imageFigures);
  const stylesPart = 'word/styles.xml';
  const styles: string = zip.readAsText(stylesPart);
  const existingHead = /<w:style w:type="paragraph" w:styleId="Heading1">[\s\S]*?<\/w:style>/u;
  if (!existingHead.test(styles)) throw Error('Word 章节样式无法核验。');
  const headings = [30, 26, 24, 22, 22, 22].map((size, index) => {
    const level = index + 1;
    return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="BodyText"/><w:qFormat/>` +
      `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${index ? 140 : 260}" w:after="${index ? 90 : 140}" w:line="280" w:lineRule="auto"/><w:outlineLvl w:val="${index}"/></w:pPr>` +
      `<w:rPr><w:b/><w:color w:val="${index ? '233D58' : '24569B'}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
  }).join('');
  zip.updateFile(stylesPart, Buffer.from(styles.replace(existingHead, headings)));
  const diagrams = new Map<number, WordDiagram[]>();
  if (figures.length) {
    const relPart = 'word/_rels/document.xml.rels';
    const typesPart = '[Content_Types].xml';
    const relationships: string = zip.readAsText(relPart), types: string = zip.readAsText(typesPart);
    if (!relationships.includes('</Relationships>') || !types.includes('</Types>')) throw Error('Word 图片关系无法核验。');
    let imageLinks = '';
    const media = images.map(({ png, ratio }, index) => {
      const number = index + 1, id = `rIdAssistantFigure${number}`, file = `assistant-figure-${number}.png`;
      zip.addFile(`word/media/${file}`, png);
      imageLinks += `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${file}"/>`;
      return { id, file, ratio };
    });
    let drawing = 0;
    for (const [position, placements] of bySection) {
      diagrams.set(position, placements.map(figure => {
        const { file, id, ratio } = media[figure.imageIndex];
        return { reference: figure.reference, xml: inlineFigure(file, id, ++drawing, markup(figure.caption), ratio) };
      }));
    }
    zip.updateFile(relPart, Buffer.from(relationships.replace('</Relationships>', imageLinks + '</Relationships>')));
    if (!types.includes('Extension="png"')) zip.updateFile(typesPart,
      Buffer.from(types.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>')));
  }
  let previousGroup: string | undefined;
  let propertiesAtEnd = sectionProperties(0);
  const structured = figures.length > 0 || (document.sections?.length ?? 0) > 1 || document.sections?.some(section => section.group);
  let contents = paragraphs('Title', document.title);
  if (document.body !== undefined) {
    contents += wordBodyWithDiagrams(document.body.split(/\r\n?|\n/u).map(text => ({ text, xml: wordParagraph('BodyText', text) })), diagrams.get(0));
  } else {
    for (const [index, section] of document.sections!.entries()) {
      if (starts.has(index)) {
        contents = endWordSection(contents, propertiesAtEnd);
        propertiesAtEnd = sectionProperties(index);
      }
      const group = section.group?.trim();
      const first = index === 0, documentTitle = document.title.trim(), sectionTitle = section.title.trim();
      const header = headers && headerAt(index);
      const heading = group && group !== previousGroup && (!first || group !== documentTitle) && !header ? paragraphs('Heading1', group) : '';
      previousGroup = group;
      const title = group === sectionTitle || !group && header || structured && first && sectionTitle === documentTitle
        ? '' : paragraphs(group ? 'Heading2' : 'Heading1', section.title);
      let text = section.body;
      if (structured && first) {
        const [line, ...later] = text.trimStart().split(/\r\n?|\n/u);
        if (line.trim() === documentTitle && later.join('\n').trim()) text = later.join('\n');
      }
      if (starts.size) text = text.replace(/^(?:[^\S\r\n]*\r?\n)+|(?:\r?\n[^\S\r\n]*)+$/gu, '');
      const blocks = wordSectionBlocks(text, group && group !== sectionTitle ? 2 : 1);
      if (heading || title) {
        for (const block of blocks) {
          if (block.text?.trim() !== '') break;
          block.xml = wordKeepNext(block.xml);
        }
      }
      const expected = diagrams.get(index + 1);
      const bodyText = wordBodyWithDiagrams(blocks, expected, galleries.has(index + 1));
      if (expected && expected.some(diagram => !bodyText.includes(diagram.xml))) throw Error('Word 附图未能写入对应章节。');
      contents += heading + title + bodyText;
    }
  }
  const withMath = main.replace('<w:document ', '<w:document xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ');
  const output = withMath.replace(body, () => `<w:body>${contents}${propertiesAtEnd}</w:body>`);
  if ([...output.matchAll(/<w:sectPr>/gu)].length !== starts.size + 1)
    throw Error('Word 分节未能完整写入。');
  if (headers && [...output.matchAll(/<w:headerReference\b/gu)].length !== starts.size + 1)
    throw Error('Word 节页眉未能完整写入。');
  zip.updateFile(part, Buffer.from(output));
  return zip.toBuffer() as Buffer;
}

function spreadsheet(rows: string[][], zip: OfficeExporters['zipEntries']) {
  const spreadsheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const typeBase = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const cells = rows.map((row, index) => `<row r="${index + 1}">${row.map((cell, column) =>
    `<c r="${String.fromCharCode(65 + column)}${index + 1}" t="inlineStr"><is><t xml:space="preserve">${markup(cell)}</t></is></c>`).join('')}</row>`).join('');
  return zip({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${typeBase}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${typeBase}.worksheet+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${relNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${spreadsheetNs}" xmlns:r="${relNs}"><sheets><sheet name="成果" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${spreadsheetNs}"><sheetData>${cells}</sheetData></worksheet>`,
  });
}

function typeset(title: string, sections: Section[]) {
  const safe = (value: string) => value.replace(/[\\{}$&#_%~^]/g, c =>
    ({ '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' })[c] || `\\${c}`);
  const needsCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const documentClass = needsCjk.test(title) || sections.some(section => needsCjk.test(section.title) || needsCjk.test(section.body))
    ? '\\documentclass[UTF8]{ctexart}' : '\\documentclass{article}';
  return Buffer.from([documentClass, `\\title{${safe(title)}}`, '\\begin{document}', '\\maketitle',
    ...sections.map(section => `\\section{${safe(section.title)}}\n${safe(section.body)}`), '\\end{document}', ''].join('\n\n'));
}

async function printPdf(title: string, sections: Section[]) {
  const stage = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, javascript: false } });
  try {
    const html = `<!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font:11pt/1.55 system-ui,'Microsoft YaHei',sans-serif;color:#17212d;margin:0}h1{font-size:22pt}h2{font-size:15pt;break-after:avoid}p{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>${markup(title)}</h1>${sections.map(section => `<h2>${markup(section.title)}</h2><p>${markup(section.body)}</p>`).join('')}`;
    await stage.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await stage.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
  } finally { stage.destroy(); }
}

export async function renderAssistantWorkbenchOutput(format: Exclude<AssistantWorkbenchFormat, 'html'>, value: unknown, home: string,
  options: WordOutputOptions = {}) {
  const document = value as Document | undefined;
  const text = (part: unknown, max: number) => typeof part === 'string' && part.trim().length > 0 && part.length <= max;
  if (!document || !text(document.title, 200)) throw Error('请提供有效的成果标题。');
  if (format === 'xlsx') {
    const rows = document.rows;
    if (!Array.isArray(rows) || !rows.length || rows.length > 100 || rows.some(row =>
      !Array.isArray(row) || !row.length || row.length > 26 || row.some(cell => typeof cell !== 'string' || cell.length > 1000)))
      throw Error('请提供最多 100 行 26 列的文本表格。');
    return spreadsheet(rows, (await officeExporters(home)).zipEntries);
  }
  const wordText = (part: unknown, max: number) => text(part, max) &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\p{Surrogate}]/u.test(part as string);
  if (format === 'docx' && !wordText(document.title, 200)) throw Error('Word 标题包含无法保存的字符。');
  if (format === 'docx' && document.body !== undefined) {
    if (!wordText(document.body, wordTextLimit) || document.sections !== undefined) throw Error('请提供有效的 Word 正文，或单独提交自带标题的章节。');
    if (options.templateDocx !== undefined) return wordOriginalTemplate(document, options);
    return wordDocument(document, await officeExporters(home), options);
  }
  const sections = document.sections;
  const drawnSections = format === 'docx' && Array.isArray(sections)
    ? new Set(wordFigures(document.figures, sections.length).map(({ sectionIndex }) => sectionIndex)) : undefined;
  const emptyDrawingSection = (section: Section, index: number) => drawnSections?.has(index + 1) &&
    typeof section.body === 'string' && /^[\r\n]*$/u.test(section.body);
  const emptyTemplateSlide = (section: Section) => format === 'pptx' && options.templatePptx && section.body === '';
  if (!Array.isArray(sections) || !sections.length || sections.length > 30 ||
    sections.some((section, index) => !section || !text(section.title, 200) || !emptyTemplateSlide(section) && !emptyDrawingSection(section, index) &&
      !text(section.body, format === 'pptx' ? 550 : format === 'docx' ? wordTextLimit : 8000)))
    throw Error('请提供每节有标题和正文的有效成果内容。');
  if (format === 'pdf') return printPdf(document.title, sections);
  if (format === 'tex') return typeset(document.title, sections);
  if (format === 'docx') {
    if (sections.some((section, index) => !wordText(section.title, 200) || !emptyDrawingSection(section, index) && !wordText(section.body, wordTextLimit) ||
        (section.group !== undefined && !wordText(section.group, 200))) ||
        sections.reduce((length, section) => length + section.body.length, 0) > wordTextLimit)
      throw Error('Word 成果正文最多 20000 字，且必须可以完整写入。');
    if (options.templateDocx !== undefined) return wordOriginalTemplate(document, options);
    return wordDocument(document, await officeExporters(home), options);
  }
  if (options.templatePptx) return presentationFromTemplate(home, options.templatePptx, sections);
  const exporters = await officeExporters(home);
  return exporters.makePptx({ title: document.title,
    slides: sections.map((section, index) => ({ ...section, layout: index === 0 && section.body.length < 160 ? 'cover' : 'bullets' })) });
}
