import { inflateRawSync } from "node:zlib";
import { createRequire } from "node:module";
import type { LocalFolderFileKind } from "../../src/types/localFolder";
import { learningPdfByteLimit, localFolderFail, localFolderLimits } from "./localFolder";

export type IsolatedDocumentKind = LocalFolderFileKind | "pptx" | "xlsx" |
  "learning-word" | "learning-pptx" | "learning-xlsx" | "learning-pdf" | "workbench-pdf";
export const workbenchPdfTextLimit = 48000;
export type IsolatedDocumentResult = {
  text: string;
  pageCount?: number;
  truncated?: boolean;
  ocrPages?: number[];
  pages?: { page: number; text: string }[];
};
const officeEntities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
const wordSectionHeaderMarker = "@deepchat-word-section-headers-v1";

function sanitizeWordLearningText(text: string) {
  // This reserved prefix is added by the parser after reading the package.
  return text.replace(/[\x00-\x08\x0b\x0e-\x1f]/gu, "")
    .replace(/^([^\S\r\n]*)@deepchat-word-section-headers-v1(?=\s|$)/gmu, "$1＠deepchat-word-section-headers-v1");
}

function officeZip(bytes: Uint8Array) {
  const AdmZip = require("adm-zip");
  try {
    const zip = new AdmZip({ input: Buffer.from(bytes), readEntries: true });
    if (zip.getEntries().length > 500) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    return zip;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("LOCAL_FOLDER_")) throw error;
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  }
}

function readOfficeXml(zip: ReturnType<typeof officeZip>, name: string) {
  try {
    const entry = zip.getEntry(name);
    if (!entry || entry.header.size > 2097152 || entry.header.compressedSize > 10485760)
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const compressed = entry.getCompressedData();
    const data = entry.header.method === 0 ? compressed
      : entry.header.method === 8 ? inflateRawSync(compressed, { maxOutputLength: 2097152 }) : null;
    if (!data || data.length !== entry.header.size) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    return xml;
  } catch { localFolderFail("LOCAL_FOLDER_PARSE_FAILED"); }
}

function decodeOfficeText(value: string) {
  return value.replace(/&([^;]+);/g, (_all, entity: string) => {
    const named = officeEntities.get(entity);
    if (named !== undefined) return named;
    const match = /^#(x[\da-f]+|\d+)$/i.exec(entity);
    if (!match) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const code = match[1].toLowerCase().startsWith("x") ? parseInt(match[1].slice(1), 16) : Number(match[1]);
    if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    return String.fromCodePoint(code);
  });
}

// These two formats use the fixed layouts of the automatic workbench exporters.
// Read their data without evaluating formulas, loading relationships or rendering.
function readWorkbenchOffice(bytes: Uint8Array, kind: "pptx" | "xlsx") {
  const zip = officeZip(bytes);
  if (kind === "pptx") {
    const properties = readOfficeXml(zip, "docProps/app.xml");
    const total = Number(/<Slides>([1-9]\d?)<\/Slides>/.exec(properties)?.[1]);
    if (!properties.includes("<Application>DSH Research Workbench</Application>") || !Number.isInteger(total) || total > 30)
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const slides = [];
    for (let slide = 1; slide <= total; slide++) {
      const xml = readOfficeXml(zip, `ppt/slides/slide${slide}.xml`);
      const content = Array.from(xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g), match => match[1])
        .filter(shape => /<p:cNvPr id="\d+" name="(?:标题|主标题|副标题|正文)"\/>/.test(shape));
      const lines = content.flatMap(shape => Array.from(shape.matchAll(/<a:t>([^<]*)<\/a:t>/g), match => decodeOfficeText(match[1])));
      if (!lines.some(line => line.trim())) localFolderFail("LOCAL_FOLDER_NO_TEXT");
      slides.push(`第 ${slide} 张\n${lines.join("\n")}`);
      if (slides.join("\n\n").length > 6000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    }
    return { text: slides.join("\n\n") };
  }
  const workbook = readOfficeXml(zip, "xl/workbook.xml");
  if (!workbook.includes('<sheets><sheet name="成果" sheetId="1" r:id="rId1"/></sheets>'))
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  const sheet = /<sheetData>([\s\S]+)<\/sheetData>/.exec(readOfficeXml(zip, "xl/worksheets/sheet1.xml"))?.[1];
  if (!sheet) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  const rows = [];
  let remainder = sheet;
  while (remainder) {
    const row = /^<row r="(\d+)">([\s\S]+?)<\/row>/.exec(remainder);
    if (!row || Number(row[1]) !== rows.length + 1 || rows.length >= 100) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const cells = [];
    let contents = row[2];
    while (contents) {
      const cell = /^<c r="([A-Z]\d+)" t="inlineStr"><is><t xml:space="preserve">([^<]*)<\/t><\/is><\/c>/.exec(contents);
      if (!cell || cell[1] !== String.fromCharCode(65 + cells.length) + row[1] || cells.length >= 26)
        localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
      cells.push(decodeOfficeText(cell[2]));
      contents = contents.slice(cell[0].length);
    }
    rows.push(cells);
    remainder = remainder.slice(row[0].length);
    if (JSON.stringify(rows).length > 6000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  }
  if (!rows.some(row => row.some(cell => cell.trim()))) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  return { text: JSON.stringify(rows) };
}

export async function parseLocalDocument(
  bytes: Uint8Array,
  kind: IsolatedDocumentKind,
  pdfPages?: number[],
): Promise<IsolatedDocumentResult> {
  const limit = kind === "learning-pdf" ? learningPdfByteLimit : localFolderLimits.pdfBytes;
  if (bytes.byteLength > limit) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  if (kind === "pptx" || kind === "xlsx") return readWorkbenchOffice(bytes, kind);
  if (kind === "learning-pptx" || kind === "learning-xlsx") return readLearningOffice(bytes, kind);
  if (kind === "learning-word") {
    const buffer = Buffer.from(bytes);
    // Word 97–2003 uses CFB, even if the file has a .docx suffix.
    if (buffer.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1") {
      const WordOleExtractor = require("word-extractor/lib/word-ole-extractor");
      const BufferReader = require("word-extractor/lib/buffer-reader");
      // The pinned extractor's OLE hook supplies the WordDocument stream.
      // Check the clear format flags before allowing text extraction.
      const extractor = new class extends WordOleExtractor {
        extractWordDocument(document: unknown, stream: Buffer) {
          if (stream.length >= 12 && (stream.readUInt16LE(10) & 0x8100))
            localFolderFail("LOCAL_FOLDER_ENCRYPTED");
          return super.extractWordDocument(document, stream);
        }
      }();
      const reader = new BufferReader(buffer);
      await reader.open();
      const document = await extractor.extract(reader).finally(() => reader.close());
      const options = { filterUnicode: false, includeFooters: false };
      const header: string = document.getHeaders(options), body: string = document.getBody(options);
      const text = [header, body].filter(value => value.trim()).join("\n\n");
      if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
      return boundLearningText(sanitizeWordLearningText(text));
    }
    if (buffer.subarray(0, 4).toString("hex") !== "504b0304")
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  }
  if (kind === "docx" || kind === "learning-word") {
    const zip = officeZip(bytes);
    const xml = readOfficeXml(zip, "word/document.xml");
    if (!/<w:document\b/.test(xml) || !/<\/w:document>/.test(xml))
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const text = kind === "learning-word" ? readWordSections(zip, xml) : readWordText(xml);
    if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
    return kind === "learning-word" ? boundLearningText(text) : { text };
  }
  const learning = kind === "learning-pdf";
  const workbench = kind === "workbench-pdf";
  if (kind !== "pdf" && !learning && !workbench) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  // Electron 22 utility processes run Node16 but PDF.js identifies them as a
  // browser without a DOM. Use its official legacy build and a preloaded local
  // worker handler, so neither a browser Worker nor a script URL is needed.
  const legacyUtility = Boolean(
    process.versions.electron && process.type === "utility",
  );
  const pdfjs = legacyUtility
    ? require("pdfjs-dist/legacy/build/pdf.js")
    : require("pdfjs-dist/build/pdf.js");
  const pdfGlobal = globalThis as typeof globalThis & { pdfjsWorker?: unknown };
  if (typeof pdfGlobal.ReadableStream !== "function") {
    const pdfRequire = createRequire(require.resolve("pdfjs-dist/package.json"));
    pdfGlobal.ReadableStream = pdfRequire(
      "web-streams-polyfill/dist/ponyfill.js",
    ).ReadableStream;
  }
  pdfGlobal.pdfjsWorker = legacyUtility
    ? require("pdfjs-dist/legacy/build/pdf.worker.js")
    : require("pdfjs-dist/build/pdf.worker.js");
  let loading: any, document: any;
  try {
    // Byte-only, no eval, no image rendering, no external assets or JS actions.
    loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableStream: true,
      stopAtErrors: true,
      verbosity: 0,
    });
    document = await loading.promise;
    if (document.numPages > 200) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    const requested = workbench && pdfPages?.length ? pdfPages : undefined;
    if (requested && (requested.length > 200 || new Set(requested).size !== requested.length ||
        requested.some(page => !Number.isInteger(page) || page < 1 || page > document.numPages)))
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const pageNumbers = requested ?? Array.from({ length: document.numPages }, (_, index) => index + 1);
    let text = "";
    let extractedLength = 0;
    const ocrPages: number[] = [];
    const pages: NonNullable<IsolatedDocumentResult["pages"]> = [];
    for (const pageNumber of pageNumbers) {
      const page = await document.getPage(pageNumber),
        content = await page.getTextContent(),
        body = content.items
          .map((item: { str?: string; hasEOL?: boolean }) =>
            typeof item.str === "string" ? item.str + (item.hasEOL ? "\n" : " ") : "",
          )
          .join("");
      if (workbench) {
        await page.cleanup();
        const extracted = body.trim();
        extractedLength += extracted.length;
        if (extractedLength > workbenchPdfTextLimit) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
        pages.push({ page: pageNumber, text: extracted });
        continue;
      }
      if (body.trim()) {
        const pageText = `### 第${pageNumber}页提取文字\n\n${learning ? body.trim() : body}`;
        if (learning) pages.push({ page: pageNumber, text: pageText.slice(0, 24001) });
        text += `${pageText}\n\n`;
      }
      else if (learning) ocrPages.push(pageNumber);
      await page.cleanup();
      if (learning && text.length > 24000) return { ...boundLearningText(text), pageCount: document.numPages, ocrPages, pages };
      if (text.length > 200000 || Buffer.byteLength(JSON.stringify(text), "utf8") > 512000)
        localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    }
    if (workbench) {
      if (!extractedLength) localFolderFail("LOCAL_FOLDER_NO_TEXT");
      return { text: "", pages, pageCount: document.numPages };
    }
    if (!text.trim() && !learning) localFolderFail("LOCAL_FOLDER_NO_TEXT");
    return { text, pageCount: document.numPages, ...(learning ? { ocrPages, pages } : {}) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("LOCAL_FOLDER_"))
      throw error;
    if ((error as { name?: string })?.name === "PasswordException")
      localFolderFail("LOCAL_FOLDER_ENCRYPTED");
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  } finally {
    try {
      if (document) await document.destroy();
      else if (loading) await loading.destroy();
    } catch {
      /* process is also bounded by its parent */
    }
  }
}

function readWordText(xml: string) {
  const body = xml.replace(/<w:(del|moveFrom|drawing|pict|object)(?:\s[^>]*?)?>[\s\S]*?<\/w:\1\s*>/g, "");
  let text = "";
  for (const match of body.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<\/w:p>/g)) {
    text += match[1] !== undefined ? decodeOfficeText(match[1]) : match[0].startsWith("<w:tab") ? "\t" : "\n";
    if (text.length > 200000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  }
  if (Buffer.byteLength(JSON.stringify(text), "utf8") > 512000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  return text;
}

function readWordSections(zip: ReturnType<typeof officeZip>, xml: string) {
  const relsPath = "word/_rels/document.xml.rels";
  const fallback = () => sanitizeWordLearningText(readWordText(xml));
  if (!zip.getEntry(relsPath)) return fallback();
  const attributes = (tag: string) => Object.fromEntries(Array.from(tag.matchAll(/\s([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
    ([, name, doubleQuoted, singleQuoted]) => [name, doubleQuoted ?? singleQuoted]));
  const headers = new Map<string, string>();
  for (const [tag] of readOfficeXml(zip, relsPath).matchAll(/<Relationship\b[^>]*>/g)) {
    const link = attributes(tag);
    const filename = /^(?:\/word\/)?(header[\w.-]*\.xml)$/.exec(link.Target ?? "")?.[1];
    if (link.Id && link.Type?.endsWith("/header") && (!link.TargetMode || link.TargetMode === "Internal") && filename)
      headers.set(link.Id, `word/${filename}`);
  }
  if (!headers.size) return fallback();
  const included = new Set<string>();
  const sectionHeaders: string[] = [];
  const sections = Array.from(xml.matchAll(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g));
  const bodyStart = xml.search(/<w:body\b/u);
  let checked = bodyStart >= 0 && sections.length >= 3 && sections.length <= 8 && !/<w:sectPrChange\b/u.test(xml) &&
    sections.every((section, index) => section.index > bodyStart &&
      (index === sections.length - 1 ? /^\s*<\/w:body>/u : /^\s*<\/w:pPr>/u).test(xml.slice(section.index + section[0].length)));
  let text = "", from = 0;
  for (const section of sections) {
    const properties = section[0];
    const references = Array.from(properties.matchAll(/<w:headerReference\b[^>]*>/g), ([tag]) => attributes(tag));
    const type = properties.match(/<w:type\b[^>]*>/u)?.[0];
    if (references.length !== 1 || references[0]["w:type"] !== "default" ||
        (type && attributes(type)["w:val"] !== "nextPage") || /<w:titlePg\b/u.test(properties)) checked = false;
    for (const reference of references) {
      const entry = headers.get(reference["r:id"]);
      if (!entry || included.has(entry) || !zip.getEntry(entry)) continue;
      included.add(entry);
      const headerXml = readOfficeXml(zip, entry);
      const header = readWordText(headerXml).trim();
      if (header) text += `${header}\n`;
      if (checked && header.length >= 2 && header.length <= 80 &&
          /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .()（）·、&:：‐‑–—-]*$/u.test(header) &&
          /\p{L}/u.test(header) && !/[.:：]$/u.test(header) &&
          !/<w:(?:fldSimple|instrText|fldChar|drawing|pict|object|sdt|tbl|hyperlink|br|tab|del|moveFrom)\b/u.test(headerXml)) {
        sectionHeaders.push(header);
      }
    }
    text += `${readWordText(xml.slice(from, section.index)).trim()}\n\n`;
    if (text.length > 24000) return sanitizeWordLearningText(text);
    from = section.index + section[0].length;
  }
  const combined = sanitizeWordLearningText(text + readWordText(xml.slice(from)));
  if (!checked || sections.length !== sectionHeaders.length || sectionHeaders.join(" → ").length > 450 ||
      new Set(sectionHeaders.map(title => title.normalize("NFKC").replace(/\s+/gu, "").toLowerCase())).size !== sections.length) return combined;
  const marker = `${wordSectionHeaderMarker} ${JSON.stringify(sectionHeaders)}\n`;
  return marker.length + combined.length <= 24000 ? marker + combined : combined;
}

function boundLearningText(text: string) {
  const limit = 24001;
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text };
}

function readLearningOffice(bytes: Uint8Array, kind: "learning-pptx" | "learning-xlsx") {
  const zip = officeZip(bytes);
  const isSlides = kind === "learning-pptx";
  const pattern = isSlides ? /^ppt\/slides\/slide(\d+)\.xml$/ : /^xl\/worksheets\/sheet(\d+)\.xml$/;
  const names = (zip.getEntries() as { entryName: string }[])
    .map(({ entryName }) => ({ entryName, number: Number(pattern.exec(entryName)?.[1]) }))
    .filter(({ number }) => Number.isSafeInteger(number))
    .sort((a, b) => a.number - b.number);
  if (!names.length) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  const runs = (xml: string, presentation = false) => Array.from(
    xml.matchAll(presentation ? /<a:t(?:\s+[^>]*?)?>([^<]*)<\/a:t>/g : /<t(?:\s+[^>]*?)?>([^<]*)<\/t>/g),
    match => decodeOfficeText(match[1]),
  );
  const shared = !isSlides && zip.getEntry("xl/sharedStrings.xml")
    ? Array.from(readOfficeXml(zip, "xl/sharedStrings.xml").matchAll(/<si(?:\s+[^>]*?)?>([\s\S]*?)<\/si>/g),
      match => runs(match[1]).join(""))
    : [];
  let text = "";
  for (const { entryName, number } of names) {
    const xml = readOfficeXml(zip, entryName);
    const lines = isSlides
      ? runs(xml, true)
      : Array.from(xml.matchAll(/<row(?:\s+[^>]*?)?>([\s\S]*?)<\/row>/g), ([, row]) =>
        Array.from(row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g), ([, attributes, body = ""]) => {
          if (/<f(?:\s|>|\/>)/.test(body)) return "";
          const type = /\bt="([^"]+)"/.exec(attributes)?.[1];
          const value = /<v(?:\s+[^>]*?)?>([^<]*)<\/v>/.exec(body)?.[1];
          if (type === "e") return "";
          if (type === "s") return shared[Number(value)] ?? "";
          if (type === "inlineStr") return runs(body).join("");
          return value === undefined ? "" : decodeOfficeText(value);
        }).join("\t"));
    if (lines.some(line => line.trim()))
      text += `### 第 ${number} ${isSlides ? "张幻灯片" : "个工作表"}\n\n${lines.join("\n")}\n\n`;
    if (text.length > 24000) return boundLearningText(text);
  }
  if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  return { text };
}

// This entry runs in an isolated Electron utility process (Node16). Node test
// imports have no parentPort, so importing the actual parser is side-effect-free.
const port = (
  process as typeof process & {
    parentPort?: {
      once: (event: string, callback: (event: { data: any }) => void) => void;
      postMessage: (message: unknown) => void;
    };
  }
).parentPort;
if (port)
  port.once("message", async (event) => {
    try {
      const data = event.data;
      if (
        !data ||
        !(data.bytes instanceof Uint8Array) ||
        !["pdf", "docx", "pptx", "xlsx", "learning-word", "learning-pptx", "learning-xlsx", "learning-pdf", "workbench-pdf"].includes(data.kind) ||
        (data.pdfPages !== undefined && (data.kind !== "workbench-pdf" || !Array.isArray(data.pdfPages)))
      )
        localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
      port.postMessage({
        ok: true,
        ...(await parseLocalDocument(data.bytes, data.kind, data.pdfPages)),
      });
    } catch (error) {
      const code =
        error instanceof Error
          ? /^LOCAL_FOLDER_[A-Z_]+/.exec(error.message)?.[0]
          : undefined;
      port.postMessage({ ok: false, code: code ?? "LOCAL_FOLDER_PARSE_FAILED" });
    }
  });
