import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow } from "electron";
import { researchPlugin } from "../utils/dshPlugin";
const { assistantWordMaxFigures, workbenchHtmlEditMaxBytes } = require('./localDshRuntime') as typeof import('../../../../integrations/deepseek-harness/desktop/local-runtime');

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

export async function verifyAssistantWorkbenchOutput(file: string, format: AssistantWorkbenchFormat, expectedDigest: string) {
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
      if (hasExpectedFormat(bytes, format)) return digest;
    } catch { /* An unparseable file stays local for manual recovery. */ }
  } finally {
    await handle.close();
  }
}

type Section = { title: string; body: string; group?: string };
type Figure = { caption: string; nodes: string[]; sectionIndex: number };
type Document = { title: string; body?: string; sections?: Section[]; rows?: string[][]; figures?: unknown };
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

async function officeExporters(home: string) {
  const directory = path.join(home, 'profiles', 'web', 'node_modules', researchPlugin.name);
  const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  if (manifest.name !== researchPlugin.name || manifest.version !== researchPlugin.version)
    throw Error('当前科研插件导出版本无法核验，请在工作台手动生成。');
  const handle = await open(path.join(directory, 'lib', 'workbench', 'office.js'), 'r');
  const integrityError = '科研插件导出模块未通过完整性校验，请重新安装内置版本。';
  const bytes = Buffer.alloc(officeExporter.byteLength);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== bytes.length) throw Error(integrityError);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== officeExporter.sha256)
      throw Error(integrityError);
  } finally { await handle.close(); }
  // The profile is writable. Execute the verified snapshot rather than reopening its path.
  return await import(`data:text/javascript;base64,${bytes.toString('base64')}`) as OfficeExporters;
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

function explicitFigureNumber(caption: string) {
  const text = caption.normalize('NFKC').replace(/^[\[(【]\s*/u, '');
  const decimal = /^(?:(?:附?图|插图)\s*|fig(?:ure)?(?:\.\s*|\s+))(\d+(?:[.\-‐‑–]\d+)*(?:[a-z](?![a-z]))?)/iu.exec(text)?.[1];
  if (decimal) return decimal.toLowerCase().replace(/[‐‑–]/gu, '-').replace(/(^|[.\-])0+(?=\d)/gu, '$1');
  const chinese = /^(?:附?图|插图)\s*([零〇一二两三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两三四五六七八九])(?=$|[\s:、.,，)\]】])/u.exec(text)?.[1];
  if (!chinese) return;
  const digit = (value: string) => '零一二三四五六七八九'.indexOf(value === '〇' ? '零' : value === '两' ? '二' : value);
  const [tens, ones] = chinese.split('十');
  return String(ones === undefined ? digit(tens) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0));
}

function wordFigureCaptions(figures: Figure[]) {
  const numbers = figures.map(figure => explicitFigureNumber(figure.caption));
  const variants = new Map<string, Map<string, number>>();
  for (const [index, figure] of figures.entries()) {
    const number = numbers[index];
    if (number === undefined) continue;
    const nodes = JSON.stringify(figure.nodes);
    const diagrams = variants.get(number) ?? new Map<string, number>();
    if (!diagrams.has(nodes)) diagrams.set(nodes, diagrams.size + 1);
    variants.set(number, diagrams);
  }
  let next = 1;
  return figures.map(({ caption, nodes }, index) => {
    const number = numbers[index];
    if (number === undefined) {
      while (variants.has(String(next))) next++;
      return `图${next++}　${caption}`;
    }
    const diagrams = variants.get(number)!;
    return diagrams.size === 1 ? caption : `${caption}（同号不同示意，第${diagrams.get(JSON.stringify(nodes))}幅）`;
  });
}

const wordFigureWidth = 880;
const wordFigureHeight = (count: number) => 20 + 62 * count + 22 * (count - 1);
// The renderer reads escaped JSON from an inert DOM element. This fixed code
// never interpolates labels, file paths, or URLs into executable JavaScript.
const drawWordFigures = String.raw`JSON.parse(document.getElementById('figure-data').textContent).map(({ nodes, width, height }, index) => {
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
    context.fillStyle = 'rgb(' + (234 + index * 3) + ',245,250)';
    context.fill();
    context.strokeStyle = '#39738f';
    context.lineWidth = 2;
    context.stroke();
    const lines = [''];
    for (const character of node) {
      const last = lines.length - 1;
      if (lines.length === 2 || context.measureText(lines[last] + character).width <= width - 90) lines[last] += character;
      else lines.push(character);
    }
    context.fillStyle = '#142a3c';
    lines.forEach((text, line) => context.fillText(text, centre, top + 31 + (line - (lines.length - 1) / 2) * 26, width - 90));
    if (row === nodes.length - 1) return;
    const gap = top + 62;
    context.fillStyle = '#39738f';
    context.fillRect(centre - 1.5, gap, 3, 13);
    context.beginPath();
    context.moveTo(centre - 6, gap + 12);
    context.lineTo(centre + 6, gap + 12);
    context.lineTo(centre, gap + 20);
    context.fill();
  });
  return canvas.toDataURL('image/png');
})`;

async function renderWordFigures(figures: Figure[]) {
  if (!figures.length) return [];
  const stage = new BrowserWindow({ show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  const inputs = figures.map(({ nodes }) => ({ nodes, width: wordFigureWidth, height: wordFigureHeight(nodes.length) }));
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

function inlineFigure(pngName: string, relationship: string, number: number, caption: string, ratio: number) {
  const cx = 5181600, cy = Math.round(cx * ratio);
  return [
    '<w:p><w:pPr><w:keepNext/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>',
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
    '</wp:inline></w:drawing></w:r></w:p>',
    `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>${caption}</w:t></w:r></w:p>`,
  ].join('');
}

function wordParagraph(style: string, line: string) {
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${style.startsWith('Heading') ? '<w:keepNext/>' : ''}</w:pPr><w:r><w:t xml:space="preserve">${markup(line)}</w:t></w:r></w:p>`;
}

function pipeTableRow(line: string): string[] | undefined {
  const text = line.trim();
  if (!text.startsWith('|') || !text.endsWith('|')) return;
  const cells: string[] = [];
  let cell = '';
  for (let i = 1; i < text.length; i++) {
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
}

function wordTable(rows: string[][]) {
  const width = Math.floor(9000 / rows[0].length);
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side =>
    `<w:${side} w:val="single" w:sz="4" w:color="B7C9D8"/>`).join('');
  const grid = rows[0].map(() => `<w:gridCol w:w="${width}"/>`).join('');
  const contents = rows.map((row, index) => {
    const header = index === 0;
    const cells = row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:fill="EAF1F7"/>' : ''}</w:tcPr>` +
      `<w:p><w:pPr><w:spacing w:after="80" w:before="80"/></w:pPr><w:r>${header ? '<w:rPr><w:b/></w:rPr>' : ''}` +
      `<w:t xml:space="preserve">${markup(cell)}</w:t></w:r></w:p></w:tc>`).join('');
    return `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${borders}</w:tblBorders>` +
    `<w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${contents}</w:tbl>`;
}

function wordSectionBody(text: string) {
  const lines = text.split(/\r\n?|\n/u);
  const contents: string[] = [];
  let literalFence: string | undefined;
  for (let i = 0; i < lines.length;) {
    const line = lines[i], trimmed = line.trim();
    const fence = /^(?:`{3,}|~{3,})/u.exec(trimmed)?.[0] ?? (trimmed === '$$' ? '$$' : undefined);
    if (literalFence) {
      if (trimmed.startsWith(literalFence) && trimmed === fence) literalFence = undefined;
    } else if (fence) literalFence = fence;
    else if (!lines[i - 1]?.trim() && trimmed.startsWith('|') && trimmed.endsWith('|')) {
      // Take the entire candidate as a block. A mismatched or ambiguous row
      // leaves every line intact, including any empty or escaped cell text.
      let end = i + 1;
      while (lines[end]?.trim().startsWith('|') && lines[end].trim().endsWith('|')) end++;
      const block = lines.slice(i, end);
      const rows = block.map(pipeTableRow);
      const columns = rows[0]?.length ?? 0;
      if (rows.length >= 3 && columns >= 2 && !lines[end]?.trim() && rows.every((row): row is string[] => row?.length === columns)) {
        const divider = rows[1].every(cell => /^:?-{3,}:?$/u.test(cell));
        contents.push(wordTable(divider ? [rows[0], ...rows.slice(2)] : rows));
      } else contents.push(...block.map(value => wordParagraph('BodyText', value)));
      i = end;
      continue;
    }
    contents.push(wordParagraph('BodyText', line));
    i++;
  }
  return contents.join('');
}

async function wordDocument(document: Document, exporters: OfficeExporters) {
  const paragraphs = (style: string, value: string) => value.split(/\r\n?|\n/u).map(line => wordParagraph(style, line)).join('');
  // Reuse the verified exporter's package, styles, and page setup. Supply the
  // actual paragraphs here because its section format always inserts numbers.
  const AdmZip = require("adm-zip");
  const zip = new AdmZip(exporters.makeDocx({ title: document.title, sections: [] }));
  const part = officeParts.docx;
  const body = /<w:body>[\s\S]*?(?=<w:sectPr>)/u;
  const main: string = zip.readAsText(part);
  if (!body.test(main)) throw Error('科研插件的 Word 文档结构无法核验。');
  const figures = wordFigures(document.figures, document.sections?.length ?? 0);
  const images = await renderWordFigures(figures);
  if (document.sections?.some(section => section.group)) {
    const part = 'word/styles.xml';
    const styles: string = zip.readAsText(part);
    if (!styles.includes('</w:styles>')) throw Error('Word 章节样式无法核验。');
    const heading2 = '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="BodyText"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>';
    if (!styles.includes('w:styleId="Heading2"')) zip.updateFile(part, Buffer.from(styles.replace('</w:styles>', heading2 + '</w:styles>')));
  }
  const diagrams = new Map<number, string>();
  if (figures.length) {
    const captions = wordFigureCaptions(figures);
    const relPart = 'word/_rels/document.xml.rels';
    const typesPart = '[Content_Types].xml';
    const relationships: string = zip.readAsText(relPart), types: string = zip.readAsText(typesPart);
    if (!relationships.includes('</Relationships>') || !types.includes('</Types>')) throw Error('Word 图片关系无法核验。');
    let imageLinks = '';
    figures.forEach((figure, index) => {
      const { png, ratio } = images[index];
      const number = index + 1, id = `rIdAssistantFigure${number}`, file = `assistant-figure-${number}.png`;
      zip.addFile(`word/media/${file}`, png);
      imageLinks += `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${file}"/>`;
      const caption = markup(`${captions[index]}（工作台生成的结构示意）`);
      diagrams.set(figure.sectionIndex, (diagrams.get(figure.sectionIndex) ?? '') + inlineFigure(file, id, number, caption, ratio));
    });
    zip.updateFile(relPart, Buffer.from(relationships.replace('</Relationships>', imageLinks + '</Relationships>')));
    if (!types.includes('Extension="png"')) zip.updateFile(typesPart,
      Buffer.from(types.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>')));
  }
  let previousGroup: string | undefined;
  const structured = figures.length > 0 || (document.sections?.length ?? 0) > 1 || document.sections?.some(section => section.group);
  const contents = paragraphs('Title', document.title) + (document.body !== undefined
    ? paragraphs('BodyText', document.body) + (diagrams.get(0) ?? '')
    : document.sections!.map((section, index) => {
      const group = section.group?.trim();
      const first = index === 0, documentTitle = document.title.trim(), sectionTitle = section.title.trim();
      const heading = group && group !== previousGroup && (!first || group !== documentTitle) ? paragraphs('Heading1', group) : '';
      previousGroup = group;
      const title = group === sectionTitle || structured && first && sectionTitle === documentTitle
        ? '' : paragraphs(group ? 'Heading2' : 'Heading1', section.title);
      let text = section.body;
      if (structured && first) {
        const [line, ...later] = text.trimStart().split(/\r\n?|\n/u);
        if (line.trim() === documentTitle && later.join('\n').trim()) text = later.join('\n');
      }
      const bodyText = structured ? wordSectionBody(text.trimStart()) : paragraphs('BodyText', text);
      return heading + title + bodyText + (diagrams.get(index + 1) ?? '');
    }).join(''));
  zip.updateFile(part, Buffer.from(main.replace(body, () => '<w:body>' + contents)));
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
  return Buffer.from(['\\documentclass[UTF8]{ctexart}', `\\title{${safe(title)}}`, '\\begin{document}', '\\maketitle',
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

export async function renderAssistantWorkbenchOutput(format: Exclude<AssistantWorkbenchFormat, 'html'>, value: unknown, home: string) {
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
    return wordDocument(document, await officeExporters(home));
  }
  const sections = document.sections;
  if (!Array.isArray(sections) || !sections.length || sections.length > 30 ||
    sections.some(section => !section || !text(section.title, 200) || !text(section.body,
      format === 'pptx' ? 550 : format === 'docx' ? wordTextLimit : 8000)))
    throw Error('请提供每节有标题和正文的有效成果内容。');
  if (format === 'pdf') return printPdf(document.title, sections);
  if (format === 'tex') return typeset(document.title, sections);
  const exporters = await officeExporters(home);
  if (format === 'docx') {
    if (sections.some(section => !wordText(section.title, 200) || !wordText(section.body, wordTextLimit) ||
        (section.group !== undefined && !wordText(section.group, 200))) ||
        sections.reduce((length, section) => length + section.body.length, 0) > wordTextLimit)
      throw Error('Word 成果正文最多 20000 字，且必须可以完整写入。');
    return wordDocument(document, exporters);
  }
  return exporters.makePptx({ title: document.title,
    slides: sections.map((section, index) => ({ ...section, layout: index === 0 && section.body.length < 160 ? 'cover' : 'bullets' })) });
}
