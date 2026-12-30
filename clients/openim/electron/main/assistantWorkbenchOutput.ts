import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow } from "electron";
import { researchPlugin } from "../utils/dshPlugin";
const { workbenchHtmlEditMaxBytes } = require('./localDshRuntime') as typeof import('../../../../integrations/deepseek-harness/desktop/local-runtime');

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

type Section = { title: string; body: string };
type Document = { title: string; body?: string; sections?: Section[]; rows?: string[][] };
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

function wordDocument(document: Document, exporters: OfficeExporters) {
  const paragraph = (style: string, line: string) =>
    `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${markup(line)}</w:t></w:r></w:p>`;
  const paragraphs = (style: string, value: string) => value.split(/\r\n?|\n/u).map(line => paragraph(style, line)).join('');
  const contents = paragraphs('Title', document.title) + (document.body !== undefined
    ? paragraphs('BodyText', document.body)
    : document.sections!.map(section => paragraphs('Heading1', section.title) + paragraphs('BodyText', section.body)).join(''));
  // Reuse the verified exporter's package, styles, and page setup. Supply the
  // actual paragraphs here because its section format always inserts numbers.
  const AdmZip = require("adm-zip");
  const zip = new AdmZip(exporters.makeDocx({ title: document.title, sections: [] }));
  const part = officeParts.docx;
  const body = /<w:body>[\s\S]*?(?=<w:sectPr>)/u;
  const main: string = zip.readAsText(part);
  if (!body.test(main)) throw Error('科研插件的 Word 文档结构无法核验。');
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
    if (sections.some(section => !wordText(section.title, 200) || !wordText(section.body, wordTextLimit)) ||
        sections.reduce((length, section) => length + section.body.length, 0) > wordTextLimit)
      throw Error('Word 成果正文最多 20000 字，且必须可以完整写入。');
    return wordDocument(document, exporters);
  }
  return exporters.makePptx({ title: document.title,
    slides: sections.map((section, index) => ({ ...section, layout: index === 0 && section.body.length < 160 ? 'cover' : 'bullets' })) });
}
